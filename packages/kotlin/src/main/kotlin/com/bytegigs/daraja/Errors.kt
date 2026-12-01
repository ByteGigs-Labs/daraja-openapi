package com.bytegigs.daraja

/** Daraja answered with an error, or could not be reached. */
public open class DarajaException(
    message: String,
    public val status: Int? = null,
    public val errorCode: String? = null,
    public val requestId: String? = null,
    public val retryAfterSeconds: Double? = null,
    public val body: String? = null,
    cause: Throwable? = null,
) : RuntimeException(message, cause) {
    /** The customer hasn't answered the STK prompt yet. */
    public val isPending: Boolean get() = errorCode == "500.001.1001"
    public val isRateLimited: Boolean get() = status == 429

    /** Your Daraja app doesn't include this API product. */
    public val isProductMissing: Boolean
        get() = status == 401 && (message ?: "").lowercase().contains("no apiproduct match")
}

/** Your input was rejected before anything was sent. */
public class DarajaValidationException(public val field: String, reason: String) :
    DarajaException("$field: $reason")
