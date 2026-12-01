<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/** Daraja's formats: EAT timestamps, the STK password, Kenyan phone numbers. */
final class Format
{
    private static function eat(): \DateTimeZone
    {
        return new \DateTimeZone('+03:00');
    }

    /** Kenyan time (EAT, UTC+3), YmdHis, whatever the server's time zone. */
    public static function timestamp(?\DateTimeInterface $when = null): string
    {
        $moment = \DateTimeImmutable::createFromInterface($when ?? new \DateTimeImmutable('now'));
        return $moment->setTimezone(self::eat())->format('YmdHis');
    }

    /** Reads a Daraja timestamp (EAT) back into a DateTimeImmutable. */
    public static function parseTimestamp(string|int|float $value): ?\DateTimeImmutable
    {
        $text = is_string($value) ? $value : sprintf('%.0f', $value);
        if (!preg_match('/^\d{14}$/', $text)) {
            return null;
        }
        $date = \DateTimeImmutable::createFromFormat('!YmdHis', $text, self::eat());
        return $date !== false && $date->format('YmdHis') === $text ? $date : null;
    }

    /** Base64 of shortcode + passkey + timestamp, as STK Push and STK Query require. */
    public static function stkPassword(string $shortCode, string $passkey, string $timestamp): string
    {
        return base64_encode($shortCode . $passkey . $timestamp);
    }

    /** 0712 345 678, +254 712 345 678, 712345678 and 0112345678 all become 2547XXXXXXXX. */
    public static function phone(string $value): string
    {
        $digits = ltrim((string) preg_replace('/[\s\-().]/', '', $value), '+');
        foreach (['/^254([71]\d{8})$/', '/^0([71]\d{8})$/', '/^([71]\d{8})$/'] as $pattern) {
            if (preg_match($pattern, $digits, $match)) {
                return '254' . $match[1];
            }
        }
        throw new ValidationException('phone', "\"{$value}\" is not a Kenyan mobile number");
    }

    public static function shortCode(?string $value, string $field = 'shortCode'): string
    {
        $text = trim((string) $value);
        if (!preg_match('/^\d{5,7}$/', $text)) {
            throw new ValidationException($field, 'must be a 5-7 digit paybill or till number');
        }
        return $text;
    }

    public static function text(?string $value, string $field, int $max, int $min = 1): string
    {
        $text = trim((string) $value);
        $length = mb_strlen($text);
        if ($length < $min) {
            throw new ValidationException($field, $min === 1 ? 'is required' : "must be at least {$min} characters");
        }
        if ($length > $max) {
            throw new ValidationException($field, "must be at most {$max} characters (got {$length})");
        }
        return $text;
    }

    public static function amount(mixed $value, int $minimum = 1): int
    {
        if (!is_int($value) || $value < $minimum) {
            throw new ValidationException('amount', "must be a whole number of shillings, at least {$minimum}");
        }
        return $value;
    }

    /** Hosts where a local mock may be reached over plain http. */
    public const LOCAL_HOSTS = ['localhost', '127.0.0.1', '[::1]', '::1'];

    /**
     * Your consumer secret travels to this URL, so it must be https, except for a
     * mock on this machine. No credentials, query or fragment.
     */
    public static function baseUrl(string $value): string
    {
        $parts = parse_url($value);
        if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            throw new ValidationException('baseUrl', 'must be a full URL');
        }
        $scheme = strtolower($parts['scheme']);
        $local = in_array(strtolower($parts['host']), self::LOCAL_HOSTS, true);
        if ($scheme !== 'https' && !($scheme === 'http' && $local)) {
            throw new ValidationException('baseUrl', 'must use https:// (http is allowed only for localhost)');
        }
        if (isset($parts['user']) || isset($parts['pass']) || isset($parts['query']) || isset($parts['fragment'])) {
            throw new ValidationException('baseUrl', 'must not contain credentials, a query or a fragment');
        }
        return rtrim($value, '/');
    }

    public static function url(string $value, string $field, bool $allowHttp): string
    {
        $parts = parse_url($value);
        if (!is_array($parts) || empty($parts['scheme']) || empty($parts['host'])) {
            throw new ValidationException($field, 'must be a full URL');
        }
        if ($parts['scheme'] !== 'https' && !($allowHttp && $parts['scheme'] === 'http')) {
            throw new ValidationException($field, 'must use https://');
        }
        return $value;
    }

    /**
     * Encrypts the initiator password into Daraja's SecurityCredential: RSA with
     * PKCS #1 v1.5 padding using Safaricom's certificate, then base64.
     * Sandbox and production certificates differ.
     */
    public static function securityCredential(string $initiatorPassword, string $certificate): string
    {
        if ($initiatorPassword === '') {
            throw new ValidationException('initiatorPassword', 'is required');
        }
        if (!str_contains($certificate, '-----BEGIN')) {
            $certificate = "-----BEGIN CERTIFICATE-----\n"
                . chunk_split(base64_encode($certificate), 64, "\n")
                . "-----END CERTIFICATE-----\n";
        }
        $key = @openssl_pkey_get_public($certificate);
        if ($key === false) {
            throw new ValidationException('certificate', 'is not a PEM or DER X.509 certificate');
        }
        if (!openssl_public_encrypt($initiatorPassword, $encrypted, $key, OPENSSL_PKCS1_PADDING)) {
            throw new ValidationException('certificate', 'could not encrypt with this certificate');
        }
        return base64_encode($encrypted);
    }
}
