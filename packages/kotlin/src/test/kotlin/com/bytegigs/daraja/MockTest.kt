package com.bytegigs.daraja

import com.sun.net.httpserver.HttpServer
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonPrimitive
import java.net.InetSocketAddress
import java.nio.file.Files
import java.nio.file.Path
import java.util.Base64
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.crypto.Cipher
import kotlin.test.AfterTest
import kotlin.test.BeforeTest
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertNotEquals
import kotlin.test.assertNotNull
import kotlin.test.assertTrue
import kotlin.time.Duration.Companion.milliseconds
import kotlin.time.Duration.Companion.seconds

/** Runs against @bytegigs/daraja-mock when DARAJA_MOCK_URL is set (CI starts it). */
class MockTest {
    private val mockUrl = System.getenv("DARAJA_MOCK_URL").orEmpty()
    private val passkey = "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919"
    private val received = LinkedBlockingQueue<Pair<String, JsonObject>>()
    private lateinit var server: HttpServer
    private lateinit var receiver: String

    @BeforeTest
    fun start() {
        server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/") { exchange ->
            val body = exchange.requestBody.readBytes().decodeToString()
            received.put(exchange.requestURI.path to Json.parseToJsonElement(body) as JsonObject)
            val reply = """{"ResultCode":"0","ResultDesc":"Accepted"}""".toByteArray()
            exchange.sendResponseHeaders(200, reply.size.toLong())
            exchange.responseBody.use { it.write(reply) }
        }
        server.start()
        receiver = "http://127.0.0.1:${server.address.port}"
    }

    @AfterTest
    fun stop() = server.stop(0)

    private fun next(): Pair<String, JsonObject> =
        received.poll(5, TimeUnit.SECONDS) ?: error("no callback arrived")

    private val urls get() = ResultUrls("$receiver/result", "$receiver/timeout")

    private fun mock(block: suspend (Daraja) -> Unit) {
        if (mockUrl.isEmpty()) {
            println("skipped: set DARAJA_MOCK_URL to run against the mock")
            return
        }
        val (certificate, key) = testCertificate
        runBlocking {
            block(
                Daraja(
                    "mock-consumer-key",
                    "mock-consumer-secret",
                    baseUrl = mockUrl,
                    shortCode = "174379",
                    passkey = passkey,
                    initiatorName = "testapi",
                    initiatorPassword = "Safaricom123!!",
                    certificate = certificate,
                ),
            )
        }
        check(key.isNotEmpty())
    }

    @Test
    fun `security credential round trips`() {
        val (certificate, key) = testCertificate
        val credential = DarajaFormat.securityCredential("Safaricom123!!", certificate)
        val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
        val private = java.security.KeyFactory.getInstance("RSA")
            .generatePrivate(java.security.spec.PKCS8EncodedKeySpec(key))
        cipher.init(Cipher.DECRYPT_MODE, private)
        assertEquals("Safaricom123!!", cipher.doFinal(Base64.getDecoder().decode(credential)).decodeToString())
        assertNotEquals(credential, DarajaFormat.securityCredential("Safaricom123!!", certificate))
        assertFailsWith<DarajaValidationException> { DarajaFormat.securityCredential("x", "nope".toByteArray()) }
    }

    @Test
    fun `tokens are cached and shared, and secrets stay out of toString`() = mock { daraja ->
        val tokens = kotlinx.coroutines.coroutineScope { (1..5).map { async { daraja.accessToken() } }.awaitAll() }
        assertEquals(1, tokens.toSet().size)
        assertTrue("mock-consumer-secret" !in daraja.toString())
    }

    @Test
    fun `ResultCode 4999 means still processing, not failed`() = mock { daraja ->
        val push = daraja.stkPush(10, "254700000006", "$receiver/cb", "INV-6", "Processing")
        val checkout = push["CheckoutRequestID"]!!.jsonPrimitive.content
        assertEquals(StkState.PENDING, daraja.stkQuery(checkout).state)
        next() // its callback, so later tests don't see it
        val status = daraja.waitForStkResult(checkout, timeout = 10.seconds, interval = 1.seconds, initialDelay = 100.milliseconds)
        assertEquals(StkState.PAID, status.state)
    }

    @Test
    fun `paid STK push, its callback and the query`() = mock { daraja ->
        val push = daraja.stkPush(10, "0708 374 149", "$receiver/cb", "INV-1", "Kotlin test")
        val checkout = push["CheckoutRequestID"]!!.jsonPrimitive.content
        val (path, body) = next()
        assertEquals("/cb", path)
        val callback = assertNotNull(Callbacks.stk(body))
        assertTrue(callback.paid)
        assertEquals(checkout, callback.checkoutRequestId)
        val status = daraja.waitForStkResult(checkout, timeout = 10.seconds, interval = 1.seconds, initialDelay = 100.milliseconds)
        assertEquals(StkState.PAID, status.state)
    }

    @Test
    fun `cancelled STK push`() = mock { daraja ->
        val push = daraja.stkPush(10, "254700000001", "$receiver/cb", "INV-2", "Kotlin test")
        val checkout = push["CheckoutRequestID"]!!.jsonPrimitive.content
        val status = daraja.waitForStkResult(checkout, timeout = 10.seconds, interval = 1.seconds, initialDelay = 100.milliseconds)
        assertEquals(StkState.FAILED, status.state)
        assertEquals(1032, status.resultCode)
    }

    @Test
    fun `bad input never leaves`() = mock { daraja ->
        val error = assertFailsWith<DarajaValidationException> {
            daraja.stkPush(10, "0708374149", "https://example.com/cb", "INV-1", "far too long a description")
        }
        assertEquals("description", error.field)
    }

    @Test
    fun `B2C pays, then times out in the queue`() = mock { daraja ->
        val accepted = daraja.b2cPayment("order-77-refund", 150, "0708374149", "Refund order 77", urls, shortCode = "600996")
        assertEquals("order-77-refund", accepted["OriginatorConversationID"]!!.jsonPrimitive.content)
        val (path, body) = next()
        val result = assertNotNull(Callbacks.asyncResult(body))
        assertEquals("/result", path)
        assertTrue(result.ok)
        assertEquals(150, result.params["TransactionAmount"]!!.int)
        daraja.b2cPayment("b", 100, "254700000005", "Payout", urls)
        assertEquals("/timeout", next().first)
    }

    @Test
    fun `C2B payment, then status and reversal`() = mock { daraja ->
        daraja.c2bRegisterUrls("$receiver/c2b/confirm", "$receiver/c2b/validate", shortCode = "600996")
        daraja.c2bSimulate(250, "0708374149", "INV-1001", shortCode = "600996")
        val payment = assertNotNull(Callbacks.c2b(next().second))
        assertEquals(250.0, payment.amount)
        daraja.transactionStatus("Confirm", urls, transactionId = payment.receipt)
        assertEquals("Completed", Callbacks.asyncResult(next().second)?.params?.get("TransactionStatus")?.content)
        daraja.reversal(payment.receipt, 250, "Paid twice", urls)
        assertEquals(payment.receipt, Callbacks.asyncResult(next().second)?.params?.get("OriginalTransactionID")?.content)
    }

    @Test
    fun `B2B, balance and QR`() = mock { daraja ->
        daraja.b2bPayment(1000, "600000", "SUP-2201", "Stock", urls)
        assertTrue(Callbacks.asyncResult(next().second)!!.ok)
        daraja.accountBalance("Daily balance", urls)
        val balances = Callbacks.asyncResult(next().second)!!.accountBalances
        assertTrue(balances.any { it.account == "Utility Account" && it.available == 49217.0 })
        val png = daraja.dynamicQr("Mama Mboga", "INV-1", 250, QrKind.TILL, "174379")
        assertEquals(listOf(0x89, 0x50, 0x4E, 0x47), png.take(4).map { it.toInt() and 0xff })
    }

    @Test
    fun `production refuses simulate and unreachable Daraja is an error`() = runBlocking {
        val live = Daraja("k", "s", environment = DarajaEnvironment.PRODUCTION, shortCode = "600996")
        assertFailsWith<DarajaValidationException> { live.c2bSimulate(1, "0708374149") }
        val down = Daraja("k", "s", baseUrl = "http://127.0.0.1:1")
        val error = assertFailsWith<DarajaException> { down.accessToken() }
        assertTrue(error.message!!.contains("reach"))
    }

    companion object {
        /** A throwaway self-signed certificate (made with openssl) standing in for Safaricom's. */
        val testCertificate: Pair<ByteArray, ByteArray> by lazy {
            val dir = Files.createTempDirectory("daraja-cert")
            val process = ProcessBuilder(
                "openssl", "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=daraja-test",
                "-keyout", dir.resolve("key.pem").toString(), "-out", dir.resolve("cert.pem").toString(),
            ).redirectErrorStream(true).start()
            check(process.waitFor() == 0) { process.inputStream.readBytes().decodeToString() }
            val keyPem = Files.readString(dir.resolve("key.pem"))
            val der = Base64.getMimeDecoder().decode(
                keyPem.substringAfter("-----BEGIN PRIVATE KEY-----").substringBefore("-----END PRIVATE KEY-----"),
            )
            Files.readAllBytes(dir.resolve("cert.pem")) to der.also { dir.toFile().deleteRecursively() }
        }

        @Suppress("unused")
        private fun path(value: String): Path = Path.of(value)
    }
}
