package com.bytegigs.daraja

import kotlinx.coroutines.delay
import kotlinx.coroutines.future.await
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonObjectBuilder
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.net.URI
import java.net.http.HttpClient
import java.net.http.HttpRequest
import java.net.http.HttpResponse
import java.time.Duration
import java.util.Base64
import kotlin.time.Duration.Companion.seconds
import kotlin.time.TimeSource

public enum class DarajaEnvironment(public val url: String) {
    SANDBOX("https://sandbox.safaricom.co.ke"),
    PRODUCTION("https://api.safaricom.co.ke"),
}

public enum class StkState { PENDING, PAID, FAILED }

public data class StkStatus(val state: StkState, val resultCode: Int? = null, val resultDesc: String = "") {
    public val meaning: String get() = resultCode?.let(::describeStkResult) ?: "Waiting for the customer"
}

public enum class TransactionType { PAYBILL, TILL }

public enum class QrKind(internal val code: String) { TILL("BG"), AGENT("WA"), PAYBILL("PB"), PHONE("SM"), BUSINESS("SB") }

/** Where Daraja sends the outcome of an asynchronous request. */
public data class ResultUrls(val result: String, val timeout: String)

/** STK Push Query's ResultCode while M-PESA is still processing a payment (seen in the sandbox, December 2026). */
private const val STILL_PROCESSING_RESULT = 4999

/**
 * A coroutine-based client for Safaricom's Daraja (M-PESA) API, for server-side
 * Kotlin (Ktor, Spring, Micronaut). Never call Daraja from an Android app: the
 * app would carry your consumer secret and passkey to every phone.
 *
 * STK Push and payouts are never retried automatically: a retry could charge or
 * pay a customer twice.
 */
public class Daraja(
    consumerKey: String,
    consumerSecret: String,
    environment: DarajaEnvironment = DarajaEnvironment.SANDBOX,
    baseUrl: String? = null,
    public val shortCode: String? = null,
    private val passkey: String? = null,
    public val initiatorName: String? = null,
    private val initiatorPassword: String? = null,
    private val certificate: ByteArray? = null,
    securityCredential: String? = null,
    private val timeout: Duration = Duration.ofSeconds(30),
    private val http: HttpClient = HttpClient.newBuilder()
        .connectTimeout(Duration.ofSeconds(10))
        .followRedirects(HttpClient.Redirect.NEVER)
        .build(),
) {
    public val baseUrl: String = DarajaFormat.baseUrl(baseUrl ?: environment.url)
    private val basic = Base64.getEncoder().encodeToString("$consumerKey:$consumerSecret".toByteArray())
    private val tokenLock = Mutex()
    @Volatile private var token: Pair<String, TimeSource.Monotonic.ValueTimeMark>? = null
    @Volatile private var credential: String? = securityCredential
    private val json = Json { ignoreUnknownKeys = true }

    init {
        if (consumerKey.isEmpty() || consumerSecret.isEmpty()) {
            throw DarajaValidationException("consumerKey", "and consumerSecret are required")
        }
    }

    override fun toString(): String = "Daraja(baseUrl=$baseUrl, shortCode=$shortCode)" // never print secrets

    /** A cached access token, refreshed a minute before it expires. Concurrent callers share one request. */
    public suspend fun accessToken(): String {
        cachedToken()?.let { return it }
        return tokenLock.withLock {
            cachedToken() ?: run {
                val response = send(
                    HttpRequest.newBuilder(URI("$baseUrl/oauth/v1/generate?grant_type=client_credentials"))
                        .header("Authorization", "Basic $basic")
                        .GET(),
                )
                val body = parseOk(response)
                val value = body.string("access_token").ifEmpty {
                    throw DarajaException("Daraja returned no access token", status = 200)
                }
                val lifetime = body.string("expires_in").toLongOrNull() ?: 0
                token = value to TimeSource.Monotonic.markNow().plus(lifetime.seconds)
                value
            }
        }
    }

    private fun cachedToken(): String? = token?.takeIf { (it.second - 60.seconds).hasNotPassedNow() }?.first

    // --- M-PESA Express ------------------------------------------------------------

    /** Sends the M-PESA PIN prompt to the customer's phone. */
    public suspend fun stkPush(
        amount: Int,
        phone: String,
        callbackUrl: String,
        accountReference: String,
        description: String,
        transactionType: TransactionType = TransactionType.PAYBILL,
        partyB: String? = null,
        shortCode: String? = null,
        passkey: String? = null,
    ): JsonObject {
        val (code, key) = stkCredentials(shortCode, passkey)
        val msisdn = DarajaFormat.phone(phone)
        val timestamp = DarajaFormat.timestamp()
        return parseOk(post("/mpesa/stkpush/v1/processrequest") {
            put("BusinessShortCode", code)
            put("Password", DarajaFormat.stkPassword(code, key, timestamp))
            put("Timestamp", timestamp)
            put("TransactionType", if (transactionType == TransactionType.TILL) "CustomerBuyGoodsOnline" else "CustomerPayBillOnline")
            put("Amount", DarajaFormat.amount(amount))
            put("PartyA", msisdn)
            put("PartyB", DarajaFormat.shortCode(partyB ?: code, "partyB"))
            put("PhoneNumber", msisdn)
            put("CallBackURL", DarajaFormat.url(callbackUrl, "callbackUrl", allowsHttp))
            put("AccountReference", DarajaFormat.text(accountReference, "accountReference", 12))
            put("TransactionDesc", DarajaFormat.text(description, "description", 13))
        })
    }

    public suspend fun stkQuery(checkoutRequestId: String, shortCode: String? = null, passkey: String? = null): StkStatus {
        val (code, key) = stkCredentials(shortCode, passkey)
        val timestamp = DarajaFormat.timestamp()
        val body = try {
            parseOk(post("/mpesa/stkpushquery/v1/query") {
                put("BusinessShortCode", code)
                put("Password", DarajaFormat.stkPassword(code, key, timestamp))
                put("Timestamp", timestamp)
                put("CheckoutRequestID", DarajaFormat.text(checkoutRequestId, "checkoutRequestId", 64))
            })
        } catch (error: DarajaException) {
            if (error.isPending) return StkStatus(StkState.PENDING)
            throw error
        }
        val result = body.string("ResultCode").toIntOrNull() ?: -1
        // M-PESA is still processing the payment: not a final answer, keep waiting.
        if (result == STILL_PROCESSING_RESULT) return StkStatus(StkState.PENDING)
        return StkStatus(if (result == 0) StkState.PAID else StkState.FAILED, result, body.string("ResultDesc"))
    }

    /** Polls until the customer answers or [timeout] passes, backing off on HTTP 429. */
    public suspend fun waitForStkResult(
        checkoutRequestId: String,
        timeout: kotlin.time.Duration = 90.seconds,
        interval: kotlin.time.Duration = 5.seconds,
        initialDelay: kotlin.time.Duration = 3.seconds,
        shortCode: String? = null,
        passkey: String? = null,
    ): StkStatus {
        val deadline = TimeSource.Monotonic.markNow() + timeout
        val base = maxOf(interval, 1.seconds)
        var wait = base
        delay(minOf(initialDelay, maxOf(-deadline.elapsedNow(), kotlin.time.Duration.ZERO)))
        while (true) {
            val status = try {
                stkQuery(checkoutRequestId, shortCode, passkey).also { wait = base }
            } catch (error: DarajaException) {
                if (!error.isRateLimited) throw error
                wait = minOf(30.seconds, maxOf((error.retryAfterSeconds ?: 0.0).seconds, wait * 2))
                StkStatus(StkState.PENDING)
            }
            if (status.state != StkState.PENDING || (deadline - wait).hasPassedNow()) return status
            delay(wait)
        }
    }

    // --- C2B -----------------------------------------------------------------------

    /** Registers where M-PESA sends customer payments made to your shortcode. */
    public suspend fun c2bRegisterUrls(
        confirmationUrl: String,
        validationUrl: String,
        completeOnValidationTimeout: Boolean = true,
        shortCode: String? = null,
    ): JsonObject = parseOk(post("/mpesa/c2b/v2/registerurl") {
        put("ShortCode", code(shortCode))
        put("ResponseType", if (completeOnValidationTimeout) "Completed" else "Cancelled")
        put("ConfirmationURL", DarajaFormat.url(confirmationUrl, "confirmationUrl", allowsHttp))
        put("ValidationURL", DarajaFormat.url(validationUrl, "validationUrl", allowsHttp))
    })

    /** Sandbox only: makes Daraja send your C2B callbacks as if a customer paid. */
    public suspend fun c2bSimulate(
        amount: Int,
        phone: String,
        accountReference: String? = null,
        kind: TransactionType = TransactionType.PAYBILL,
        shortCode: String? = null,
    ): JsonObject {
        if (URI(baseUrl).host == URI(DarajaEnvironment.PRODUCTION.url).host) {
            throw DarajaValidationException("environment", "C2B simulate works only in the sandbox")
        }
        return parseOk(post("/mpesa/c2b/v2/simulate") {
            put("ShortCode", code(shortCode))
            put("CommandID", if (kind == TransactionType.TILL) "CustomerBuyGoodsOnline" else "CustomerPayBillOnline")
            put("Amount", DarajaFormat.amount(amount))
            put("Msisdn", DarajaFormat.phone(phone))
            if (!accountReference.isNullOrEmpty()) put("BillRefNumber", DarajaFormat.text(accountReference, "accountReference", 20))
        })
    }

    // --- Initiator APIs ------------------------------------------------------------

    /** Pays a customer. Reuse [originatorConversationId] on retries so you never pay twice. */
    public suspend fun b2cPayment(
        originatorConversationId: String,
        amount: Int,
        phone: String,
        remarks: String,
        urls: ResultUrls,
        commandId: String = "BusinessPayment",
        occasion: String? = null,
        shortCode: String? = null,
    ): JsonObject {
        if (commandId !in setOf("SalaryPayment", "BusinessPayment", "PromotionPayment")) {
            throw DarajaValidationException("commandId", "must be SalaryPayment, BusinessPayment or PromotionPayment")
        }
        val (name, credential) = initiator()
        return parseOk(post("/mpesa/b2c/v3/paymentrequest") {
            put("OriginatorConversationID", DarajaFormat.text(originatorConversationId, "originatorConversationId", 64))
            put("InitiatorName", name)
            put("SecurityCredential", credential)
            put("CommandID", commandId)
            put("Amount", DarajaFormat.amount(amount, 10))
            put("PartyA", code(shortCode))
            put("PartyB", DarajaFormat.phone(phone))
            put("Remarks", remarks(remarks))
            resultUrls(urls)
            if (!occasion.isNullOrEmpty()) put("Occassion", DarajaFormat.text(occasion, "occasion", 100))
        })
    }

    /** Pays another business's paybill or till. */
    public suspend fun b2bPayment(
        amount: Int,
        to: String,
        accountReference: String,
        remarks: String,
        urls: ResultUrls,
        kind: TransactionType = TransactionType.PAYBILL,
        requester: String? = null,
        shortCode: String? = null,
    ): JsonObject {
        val (name, credential) = initiator()
        return parseOk(post("/mpesa/b2b/v1/paymentrequest") {
            put("Initiator", name)
            put("SecurityCredential", credential)
            put("CommandID", if (kind == TransactionType.TILL) "BusinessBuyGoods" else "BusinessPayBill")
            put("SenderIdentifierType", "4")
            put("RecieverIdentifierType", "4")
            put("Amount", DarajaFormat.amount(amount))
            put("PartyA", code(shortCode))
            put("PartyB", DarajaFormat.shortCode(to, "to"))
            put("AccountReference", DarajaFormat.text(accountReference, "accountReference", 13))
            put("Remarks", remarks(remarks))
            resultUrls(urls)
            if (!requester.isNullOrEmpty()) put("Requester", DarajaFormat.phone(requester))
        })
    }

    /** Reverses a payment your shortcode received, by its M-PESA receipt. */
    public suspend fun reversal(
        transactionId: String,
        amount: Int,
        remarks: String,
        urls: ResultUrls,
        shortCode: String? = null,
    ): JsonObject {
        val (name, credential) = initiator()
        return parseOk(post("/mpesa/reversal/v1/request") {
            put("Initiator", name)
            put("SecurityCredential", credential)
            put("CommandID", "TransactionReversal")
            put("TransactionID", DarajaFormat.text(transactionId, "transactionId", 20))
            put("Amount", DarajaFormat.amount(amount))
            put("ReceiverParty", code(shortCode))
            put("RecieverIdentifierType", "11")
            put("Remarks", remarks(remarks))
            resultUrls(urls)
        })
    }

    /** Looks up a transaction by receipt, or a B2C payment by your OriginatorConversationID. */
    public suspend fun transactionStatus(
        remarks: String,
        urls: ResultUrls,
        transactionId: String? = null,
        originatorConversationId: String? = null,
        shortCode: String? = null,
    ): JsonObject {
        if (transactionId.isNullOrEmpty() && originatorConversationId.isNullOrEmpty()) {
            throw DarajaValidationException("transactionId", "or originatorConversationId is required")
        }
        val (name, credential) = initiator()
        return parseOk(post("/mpesa/transactionstatus/v1/query") {
            put("Initiator", name)
            put("SecurityCredential", credential)
            put("CommandID", "TransactionStatusQuery")
            put("PartyA", code(shortCode))
            put("IdentifierType", "4")
            put("Remarks", remarks(remarks))
            resultUrls(urls)
            if (!transactionId.isNullOrEmpty()) {
                put("TransactionID", DarajaFormat.text(transactionId, "transactionId", 20))
            } else {
                put("OriginatorConversationID", DarajaFormat.text(originatorConversationId, "originatorConversationId", 64))
            }
        })
    }

    /** Requests your shortcode's balances; read them with Callbacks.asyncResult(...).accountBalances. */
    public suspend fun accountBalance(remarks: String, urls: ResultUrls, till: Boolean = false, shortCode: String? = null): JsonObject {
        val (name, credential) = initiator()
        return parseOk(post("/mpesa/accountbalance/v1/query") {
            put("Initiator", name)
            put("SecurityCredential", credential)
            put("CommandID", "AccountBalance")
            put("PartyA", code(shortCode))
            put("IdentifierType", if (till) "2" else "4")
            put("Remarks", remarks(remarks))
            resultUrls(urls)
        })
    }

    /** Returns the QR code as PNG bytes. */
    public suspend fun dynamicQr(
        merchantName: String,
        reference: String,
        amount: Int,
        kind: QrKind,
        to: String,
        size: Int = 300,
    ): ByteArray {
        if (size !in 100..2000) throw DarajaValidationException("size", "must be between 100 and 2000 pixels")
        val body = parseOk(post("/mpesa/qrcode/v1/generate") {
            put("MerchantName", DarajaFormat.text(merchantName, "merchantName", 50))
            put("RefNo", DarajaFormat.text(reference, "reference", 20))
            put("Amount", DarajaFormat.amount(amount))
            put("TrxCode", kind.code)
            put("CPI", if (kind == QrKind.PHONE) DarajaFormat.phone(to) else DarajaFormat.shortCode(to, "to"))
            put("Size", size.toString())
        })
        return try {
            Base64.getDecoder().decode(body.string("QRCode")).also { require(it.isNotEmpty()) }
        } catch (error: IllegalArgumentException) {
            throw DarajaException("Daraja returned an unreadable QR code", status = 200, cause = error)
        }
    }

    // --- internals -------------------------------------------------------------------

    private val allowsHttp: Boolean get() = URI(baseUrl).host in DarajaFormat.LOCAL_HOSTS

    private fun code(shortCode: String?): String = DarajaFormat.shortCode(shortCode ?: this.shortCode)

    private fun stkCredentials(shortCode: String?, passkey: String?): Pair<String, String> {
        val key = passkey ?: this.passkey
        if (key.isNullOrEmpty()) throw DarajaValidationException("passkey", "is required (set it on the client or per call)")
        return code(shortCode) to key
    }

    private fun initiator(): Pair<String, String> {
        val name = initiatorName?.takeIf { it.isNotEmpty() }
            ?: throw DarajaValidationException("initiatorName", "is required for this API")
        val value = credential ?: run {
            val password = initiatorPassword
            val cert = certificate
            if (password == null || cert == null) {
                throw DarajaValidationException(
                    "securityCredential",
                    "set securityCredential, or initiatorPassword and Safaricom's certificate",
                )
            }
            DarajaFormat.securityCredential(password, cert).also { credential = it }
        }
        return name to value
    }

    private fun remarks(value: String) = DarajaFormat.text(value, "remarks", 100, min = 2)

    private fun JsonObjectBuilder.resultUrls(urls: ResultUrls) {
        put("ResultURL", DarajaFormat.url(urls.result, "resultUrl", allowsHttp))
        put("QueueTimeOutURL", DarajaFormat.url(urls.timeout, "timeoutUrl", allowsHttp))
    }

    private suspend fun post(path: String, body: JsonObjectBuilder.() -> Unit): HttpResponse<String> {
        val payload = buildJsonObject(body).toString() // validation runs before the token request
        val response = send(
            HttpRequest.newBuilder(URI(baseUrl + path))
                .header("Authorization", "Bearer ${accessToken()}")
                .header("Content-Type", "application/json")
                .POST(HttpRequest.BodyPublishers.ofString(payload)),
        )
        if (response.statusCode() == 401) token = null
        return response
    }

    private suspend fun send(request: HttpRequest.Builder): HttpResponse<String> = try {
        http.sendAsync(request.timeout(timeout).header("Accept", "application/json").build(), HttpResponse.BodyHandlers.ofString()).await()
    } catch (error: kotlinx.coroutines.CancellationException) {
        throw error
    } catch (error: Exception) {
        throw DarajaException("Could not reach Daraja: ${error.message ?: error::class.simpleName}", cause = error)
    }

    private fun parseOk(response: HttpResponse<String>): JsonObject {
        val body = try {
            json.parseToJsonElement(response.body()) as? JsonObject
        } catch (_: Exception) {
            null
        }
        if (response.statusCode() != 200) {
            val data = body ?: JsonObject(emptyMap())
            throw DarajaException(
                data.string("errorMessage").ifEmpty { data.string("ResultDesc") }
                    .ifEmpty { "Daraja returned HTTP ${response.statusCode()}" },
                status = response.statusCode(),
                errorCode = data.string("errorCode").ifEmpty { null },
                requestId = data.string("requestId").ifEmpty { null },
                retryAfterSeconds = response.headers().firstValue("retry-after").orElse(null)?.toDoubleOrNull(),
                body = response.body().take(2000),
            )
        }
        return body ?: throw DarajaException("Daraja returned an unexpected body", status = 200, body = response.body().take(2000))
    }
}
