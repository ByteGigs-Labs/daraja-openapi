package com.bytegigs.daraja

import java.net.URI
import java.security.cert.CertificateFactory
import java.time.Instant
import java.time.LocalDateTime
import java.time.ZoneOffset
import java.time.format.DateTimeFormatter
import java.time.format.DateTimeParseException
import java.time.format.ResolverStyle
import java.util.Base64
import javax.crypto.Cipher

/** Daraja's formats: EAT timestamps, the STK password, Kenyan phone numbers. */
public object DarajaFormat {
    private val EAT: ZoneOffset = ZoneOffset.ofHours(3)
    private val PATTERN: DateTimeFormatter =
        DateTimeFormatter.ofPattern("uuuuMMddHHmmss").withResolverStyle(ResolverStyle.STRICT)

    /** Kenyan time (EAT, UTC+3), yyyyMMddHHmmss, whatever the server's time zone. */
    public fun timestamp(at: Instant = Instant.now()): String = PATTERN.format(at.atOffset(EAT))

    /** Reads a Daraja timestamp (EAT) back into an Instant. */
    public fun parseTimestamp(value: String): Instant? {
        if (!Regex("\\d{14}").matches(value)) return null
        return try {
            LocalDateTime.parse(value, PATTERN).toInstant(EAT)
        } catch (_: DateTimeParseException) {
            null
        }
    }

    /** Base64 of shortcode + passkey + timestamp, as STK Push and STK Query require. */
    public fun stkPassword(shortCode: String, passkey: String, timestamp: String): String =
        Base64.getEncoder().encodeToString("$shortCode$passkey$timestamp".toByteArray())

    /** 0712 345 678, +254 712 345 678, 712345678 and 0112345678 all become 2547XXXXXXXX. */
    public fun phone(value: String): String {
        val digits = value.replace(Regex("[\\s\\-().]"), "").removePrefix("+")
        for ((pattern, cut) in listOf("254[71]\\d{8}" to 3, "0[71]\\d{8}" to 1, "[71]\\d{8}" to 0)) {
            if (digits.all { it in '0'..'9' } && Regex(pattern).matches(digits)) return "254" + digits.substring(cut)
        }
        throw DarajaValidationException("phone", "\"$value\" is not a Kenyan mobile number")
    }

    internal fun shortCode(value: String?, field: String = "shortCode"): String {
        val text = value.orEmpty().trim()
        if (!Regex("[0-9]{5,7}").matches(text)) {
            throw DarajaValidationException(field, "must be a 5-7 digit paybill or till number")
        }
        return text
    }

    internal fun text(value: String?, field: String, max: Int, min: Int = 1): String {
        val text = value.orEmpty().trim()
        if (text.length < min) {
            throw DarajaValidationException(field, if (min == 1) "is required" else "must be at least $min characters")
        }
        if (text.length > max) throw DarajaValidationException(field, "must be at most $max characters (got ${text.length})")
        return text
    }

    internal fun amount(value: Int, minimum: Int = 1): Int {
        if (value < minimum) throw DarajaValidationException("amount", "must be a whole number of shillings, at least $minimum")
        return value
    }

    internal val LOCAL_HOSTS: Set<String> = setOf("localhost", "127.0.0.1", "[::1]", "::1")

    /**
     * Your consumer secret travels to this URL, so it must be https, except for a
     * mock on this machine. No credentials, query or fragment.
     */
    internal fun baseUrl(value: String): String {
        val uri = try {
            URI(value)
        } catch (_: Exception) {
            null
        }
        val host = uri?.host
        if (uri?.scheme == null || host == null) throw DarajaValidationException("baseUrl", "must be a full URL")
        if (uri.scheme != "https" && !(uri.scheme == "http" && host in LOCAL_HOSTS)) {
            throw DarajaValidationException("baseUrl", "must use https:// (http is allowed only for localhost)")
        }
        if (uri.rawUserInfo != null || uri.rawQuery != null || uri.rawFragment != null) {
            throw DarajaValidationException("baseUrl", "must not contain credentials, a query or a fragment")
        }
        return value.trimEnd('/')
    }

    internal fun url(value: String, field: String, allowHttp: Boolean): String {
        val uri = try {
            URI(value)
        } catch (_: Exception) {
            null
        }
        if (uri?.scheme == null || uri.host == null) throw DarajaValidationException(field, "must be a full URL")
        if (uri.scheme != "https" && !(allowHttp && uri.scheme == "http")) {
            throw DarajaValidationException(field, "must use https://")
        }
        return value
    }

    /**
     * Encrypts the initiator password into Daraja's SecurityCredential: RSA with
     * PKCS #1 v1.5 padding using Safaricom's certificate (PEM or DER), then base64.
     */
    public fun securityCredential(initiatorPassword: String, certificate: ByteArray): String {
        if (initiatorPassword.isEmpty()) throw DarajaValidationException("initiatorPassword", "is required")
        val cert = try {
            CertificateFactory.getInstance("X.509").generateCertificate(certificate.inputStream())
        } catch (error: Exception) {
            throw DarajaValidationException("certificate", "is not a PEM or DER X.509 certificate")
        }
        val cipher = Cipher.getInstance("RSA/ECB/PKCS1Padding")
        cipher.init(Cipher.ENCRYPT_MODE, cert.publicKey)
        return Base64.getEncoder().encodeToString(cipher.doFinal(initiatorPassword.toByteArray()))
    }
}
