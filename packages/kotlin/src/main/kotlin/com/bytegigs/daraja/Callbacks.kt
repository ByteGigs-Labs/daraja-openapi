package com.bytegigs.daraja

import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.longOrNull
import java.time.Instant

public val STK_RESULT_MEANINGS: Map<Int, String> = mapOf(
    0 to "Paid",
    1 to "The customer's M-PESA balance was too low",
    1001 to "The customer already has a payment in progress",
    1019 to "The payment prompt expired",
    1025 to "Daraja could not send the prompt",
    1032 to "The customer cancelled the payment",
    1037 to "The customer's phone could not be reached, or they did not respond",
    2001 to "The customer entered the wrong PIN",
    9999 to "Daraja could not send the prompt",
)

public fun describeStkResult(code: Int): String = STK_RESULT_MEANINGS[code] ?: "Not paid (Daraja result code $code)"

/** A value Daraja sends as a string or a number. */
internal fun JsonElement?.text(): String? = when (this) {
    null, JsonNull -> null
    is JsonPrimitive -> if (isString) content else longOrNull?.toString() ?: content
    else -> null
}

internal fun JsonElement?.number(): Double? = (this as? JsonPrimitive)?.let { it.doubleOrNull ?: it.content.toDoubleOrNull() }

internal fun JsonElement?.obj(): JsonObject? = this as? JsonObject

public data class StkResult(
    val merchantRequestId: String,
    val checkoutRequestId: String,
    val resultCode: Int,
    val resultDesc: String,
    val amount: Double?,
    val receipt: String?,
    val phone: String?,
    val paidAt: Instant?,
) {
    public val paid: Boolean get() = resultCode == 0
    public val meaning: String get() = describeStkResult(resultCode)
}

public data class AccountBalance(
    val account: String,
    val currency: String,
    val available: Double,
    val reserved: Double,
    val uncleared: Double,
    val locked: Double,
)

/** What Daraja POSTs to ResultURL for B2C, B2B, reversal, status and balance. */
public data class AsyncResult(
    val ok: Boolean,
    val resultCode: String,
    val resultDesc: String,
    val conversationId: String,
    val originatorConversationId: String,
    val transactionId: String?,
    /** ResultParameters flattened, e.g. params["TransactionAmount"]. Numbers stay numbers. */
    val params: Map<String, JsonPrimitive>,
) {
    public val accountBalances: List<AccountBalance> get() = Callbacks.accountBalances(params["AccountBalance"]?.text())
}

public data class C2bPayment(
    val receipt: String,
    val amount: Double,
    val shortCode: String,
    val accountReference: String?,
    val paidAt: Instant?,
    val payerMsisdn: String?,
    val payerName: String,
)

/**
 * Readers for what Daraja POSTs to you. Daraja callbacks are not signed: confirm
 * STK results with stkQuery and large C2B payments with transactionStatus.
 */
public object Callbacks {
    private val json = Json { ignoreUnknownKeys = true }

    private fun parse(body: String): JsonObject? = try {
        json.parseToJsonElement(body) as? JsonObject
    } catch (_: Exception) {
        null
    }

    public fun stk(body: String): StkResult? = parse(body)?.let(::stk)

    public fun stk(body: JsonObject): StkResult? {
        val callback = body["Body"].obj()?.get("stkCallback").obj() ?: return null
        val checkout = callback["CheckoutRequestID"].text() ?: return null
        val code = callback["ResultCode"].number()?.toInt() ?: return null
        val items = (callback["CallbackMetadata"].obj()?.get("Item") as? JsonArray).orEmpty()
            .mapNotNull { it as? JsonObject }
            .mapNotNull { item -> item["Name"].text()?.let { it to item["Value"] } }
            .toMap()
        return StkResult(
            merchantRequestId = callback["MerchantRequestID"].text().orEmpty(),
            checkoutRequestId = checkout,
            resultCode = code,
            resultDesc = callback["ResultDesc"].text().orEmpty(),
            amount = items["Amount"].number(),
            receipt = items["MpesaReceiptNumber"].text(),
            phone = items["PhoneNumber"].text(),
            paidAt = items["TransactionDate"].text()?.let(DarajaFormat::parseTimestamp),
        )
    }

    public fun asyncResult(body: String): AsyncResult? = parse(body)?.let(::asyncResult)

    public fun asyncResult(body: JsonObject): AsyncResult? {
        val result = body["Result"].obj() ?: return null
        val conversation = (result["ConversationID"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
        val raw = result["ResultParameters"].obj()?.get("ResultParameter")
        val items = when (raw) {
            is JsonArray -> raw.mapNotNull { it as? JsonObject }
            is JsonObject -> listOf(raw)
            else -> emptyList()
        }
        val params = items.mapNotNull { item ->
            val key = item["Key"].text() ?: return@mapNotNull null
            (item["Value"] as? JsonPrimitive)?.let { key to it }
        }.toMap()
        val code = result["ResultCode"]
        return AsyncResult(
            ok = code.number() == 0.0,
            resultCode = code.text().orEmpty(),
            resultDesc = result["ResultDesc"].text().orEmpty(),
            conversationId = conversation,
            originatorConversationId = result["OriginatorConversationID"].text().orEmpty(),
            transactionId = result["TransactionID"].text()?.takeIf { it.isNotEmpty() },
            params = params,
        )
    }

    /** Splits Name|KES|Available|Reserved|Uncleared|Locked groups joined by &. */
    public fun accountBalances(value: String?): List<AccountBalance> {
        if (value.isNullOrEmpty()) return emptyList()
        return value.split("&").mapNotNull { group ->
            val parts = group.split("|")
            if (parts.size < 3) return@mapNotNull null
            fun number(index: Int) = parts.getOrNull(index)?.toDoubleOrNull() ?: 0.0
            AccountBalance(parts[0], parts[1], number(2), number(3), number(4), number(5))
        }
    }

    public fun c2b(body: String): C2bPayment? = parse(body)?.let(::c2b)

    public fun c2b(body: JsonObject): C2bPayment? {
        val receipt = (body["TransID"] as? JsonPrimitive)?.takeIf { it.isString }?.content ?: return null
        val amount = body["TransAmount"].number() ?: return null
        return C2bPayment(
            receipt = receipt,
            amount = amount,
            shortCode = body["BusinessShortCode"].text().orEmpty(),
            accountReference = body["BillRefNumber"].text()?.takeIf { it.isNotEmpty() },
            paidAt = body["TransTime"].text()?.let(DarajaFormat::parseTimestamp),
            payerMsisdn = body["MSISDN"].text()?.takeIf { it.isNotEmpty() },
            payerName = listOf("FirstName", "MiddleName", "LastName").mapNotNull { body[it].text() }
                .filter { it.isNotEmpty() }.joinToString(" "),
        )
    }
}

internal fun JsonObject.string(key: String): String = this[key].text().orEmpty()
