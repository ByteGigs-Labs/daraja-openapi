package com.bytegigs.daraja

import java.time.Instant
import kotlin.test.Test
import kotlin.test.assertEquals
import kotlin.test.assertFailsWith
import kotlin.test.assertFalse
import kotlin.test.assertNotNull
import kotlin.test.assertNull
import kotlin.test.assertTrue

class FormatTest {
    private val passkey = "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919"

    @Test
    fun `timestamps are Kenyan time`() {
        val moment = Instant.parse("2026-11-30T07:10:00Z")
        assertEquals("20261130101000", DarajaFormat.timestamp(moment))
        assertEquals(moment, DarajaFormat.parseTimestamp("20261130101000"))
        assertNull(DarajaFormat.parseTimestamp("20261332101000"))
        assertNull(DarajaFormat.parseTimestamp("2026"))
    }

    @Test
    fun `STK password matches the other SDKs`() {
        assertEquals(
            "MTc0Mzc5YmZiMjc5ZjlhYTliZGJjZjE1OGU5N2RkNzFhNDY3Y2QyZTBjODkzMDU5YjEwZjc4ZTZiNzJhZGExZWQyYzkxOTIwMjYxMTMwMTAxMDAw",
            DarajaFormat.stkPassword("174379", passkey, "20261130101000"),
        )
    }

    @Test
    fun `phones normalise`() {
        for (raw in listOf("0712 345 678", "+254 712 345 678", "712345678", "254712345678", "(0712) 345-678")) {
            assertEquals("254712345678", DarajaFormat.phone(raw), raw)
        }
        for (raw in listOf("0812345678", "12345", "07123456789", "07١٢345678", "")) {
            assertFailsWith<DarajaValidationException>(raw) { DarajaFormat.phone(raw) }
        }
    }

    @Test
    fun `callbacks are read`() {
        val paid = Callbacks.stk(
            """{"Body":{"stkCallback":{"MerchantRequestID":"m","CheckoutRequestID":"ws_CO_1","ResultCode":0,"ResultDesc":"ok",
            "CallbackMetadata":{"Item":[{"Name":"Amount","Value":1},{"Name":"MpesaReceiptNumber","Value":"TKU3XXXXXX"},
            {"Name":"Balance"},{"Name":"TransactionDate","Value":20261130101012},{"Name":"PhoneNumber","Value":254708374149}]}}}}""",
        )
        assertNotNull(paid)
        assertTrue(paid.paid)
        assertEquals(1.0, paid.amount)
        assertEquals("254708374149", paid.phone)
        assertEquals("20261130101012", DarajaFormat.timestamp(paid.paidAt!!))
        val cancelled = Callbacks.stk("""{"Body":{"stkCallback":{"CheckoutRequestID":"c","ResultCode":1032,"ResultDesc":"x"}}}""")
        assertEquals("The customer cancelled the payment", cancelled?.meaning)
        assertNull(Callbacks.stk("""{"hello":"world"}"""))
        assertNull(Callbacks.stk("not json"))
    }

    @Test
    fun `async result with one parameter and balances`() {
        val result = Callbacks.asyncResult(
            """{"Result":{"ResultType":0,"ResultCode":"0","ResultDesc":"ok","OriginatorConversationID":"o","ConversationID":"c",
            "TransactionID":"","ResultParameters":{"ResultParameter":{"Key":"AccountBalance",
            "Value":"Working Account|KES|46713.00|46713.00|0.00|0.00&Charges|KES|-220.00|-220.00|0.00|0.00"}}}}""",
        )
        assertNotNull(result)
        assertTrue(result.ok)
        assertNull(result.transactionId)
        assertEquals(listOf(46713.0, -220.0), result.accountBalances.map { it.available })
    }

    @Test
    fun `error helpers`() {
        assertTrue(DarajaException("x", status = 500, errorCode = "500.001.1001").isPending)
        assertTrue(DarajaException("Invalid API call as no apiproduct match found", status = 401).isProductMissing)
        assertFalse(DarajaException("x", status = 400).isRateLimited)
    }

    @Test
    fun `base URL must be https except locally`() {
        assertFailsWith<DarajaValidationException> { Daraja("k", "s", baseUrl = "http://evil.example") }
        assertFailsWith<DarajaValidationException> { Daraja("k", "s", baseUrl = "https://u:p@sandbox.safaricom.co.ke") }
        assertEquals("http://127.0.0.1:4010", Daraja("k", "s", baseUrl = "http://127.0.0.1:4010///").baseUrl)
    }
}
