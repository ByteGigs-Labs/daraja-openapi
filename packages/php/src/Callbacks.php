<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/**
 * Readers for what Daraja POSTs to you. Daraja callbacks are not signed:
 * confirm STK results with stkQuery() and large C2B payments with
 * transactionStatus() before you deliver.
 */
final class Callbacks
{
    public const STK_RESULT_MEANINGS = [
        0 => 'Paid',
        1 => "The customer's M-PESA balance was too low",
        1001 => 'The customer already has a payment in progress',
        1019 => 'The payment prompt expired',
        1025 => 'Daraja could not send the prompt',
        1032 => 'The customer cancelled the payment',
        1037 => "The customer's phone could not be reached, or they did not respond",
        2001 => 'The customer entered the wrong PIN',
        9999 => 'Daraja could not send the prompt',
    ];

    public static function describe(int $code): string
    {
        return self::STK_RESULT_MEANINGS[$code] ?? "Not paid (Daraja result code {$code})";
    }

    /** @param array<string,mixed>|string $body decoded JSON or the raw request body */
    private static function decode(array|string $body): ?array
    {
        if (is_string($body)) {
            $decoded = json_decode($body, true);
            return is_array($decoded) ? $decoded : null;
        }
        return $body;
    }

    /** Reads the STK Push callback. Returns null if the body isn't one. */
    public static function stk(array|string $body): ?StkResult
    {
        $data = self::decode($body);
        $callback = $data['Body']['stkCallback'] ?? null;
        if (!is_array($callback) || !isset($callback['CheckoutRequestID']) || !is_numeric($callback['ResultCode'] ?? null)) {
            return null;
        }
        $items = [];
        foreach ($callback['CallbackMetadata']['Item'] ?? [] as $item) {
            if (is_array($item) && isset($item['Name']) && array_key_exists('Value', $item)) {
                $items[$item['Name']] = $item['Value'];
            }
        }
        return new StkResult(
            merchantRequestId: (string) ($callback['MerchantRequestID'] ?? ''),
            checkoutRequestId: (string) $callback['CheckoutRequestID'],
            resultCode: (int) $callback['ResultCode'],
            resultDesc: (string) ($callback['ResultDesc'] ?? ''),
            amount: is_numeric($items['Amount'] ?? null) ? (float) $items['Amount'] : null,
            receipt: isset($items['MpesaReceiptNumber']) ? (string) $items['MpesaReceiptNumber'] : null,
            phone: isset($items['PhoneNumber']) ? sprintf('%.0f', $items['PhoneNumber']) : null,
            paidAt: isset($items['TransactionDate']) ? Format::parseTimestamp($items['TransactionDate']) : null,
            raw: $data,
        );
    }

    /** Reads what Daraja POSTs to ResultURL for B2C, B2B, reversal, status and balance. */
    public static function asyncResult(array|string $body): ?AsyncResult
    {
        $data = self::decode($body);
        $result = $data['Result'] ?? null;
        if (!is_array($result) || !is_string($result['ConversationID'] ?? null)) {
            return null;
        }
        $raw = $result['ResultParameters']['ResultParameter'] ?? [];
        $list = isset($raw['Key']) ? [$raw] : (is_array($raw) ? $raw : []);
        $params = [];
        foreach ($list as $item) {
            if (is_array($item) && is_string($item['Key'] ?? null) && array_key_exists('Value', $item)) {
                $params[$item['Key']] = $item['Value'];
            }
        }
        $code = $result['ResultCode'] ?? null;
        return new AsyncResult(
            ok: is_numeric($code) && (float) $code === 0.0,
            resultCode: is_int($code) || is_string($code) ? $code : -1,
            resultDesc: (string) ($result['ResultDesc'] ?? ''),
            conversationId: $result['ConversationID'],
            originatorConversationId: (string) ($result['OriginatorConversationID'] ?? ''),
            transactionId: ($result['TransactionID'] ?? '') !== '' ? (string) $result['TransactionID'] : null,
            params: $params,
            raw: $data,
        );
    }

    /**
     * Splits Daraja's AccountBalance string: Name|KES|Available|Reserved|Uncleared|Locked groups joined by &.
     * @return list<AccountBalance>
     */
    public static function accountBalances(mixed $value): array
    {
        if (!is_string($value) || $value === '') {
            return [];
        }
        $lines = [];
        foreach (explode('&', $value) as $group) {
            $parts = explode('|', $group);
            if (count($parts) < 3) {
                continue;
            }
            $parts = array_pad($parts, 6, '0');
            $lines[] = new AccountBalance(
                $parts[0],
                $parts[1],
                (float) $parts[2],
                (float) $parts[3],
                (float) $parts[4],
                (float) $parts[5],
            );
        }
        return $lines;
    }

    /** Reads a C2B validation or confirmation callback. */
    public static function c2b(array|string $body): ?C2bPayment
    {
        $data = self::decode($body);
        if (!is_array($data) || !is_string($data['TransID'] ?? null) || !is_numeric($data['TransAmount'] ?? null)) {
            return null;
        }
        $name = implode(' ', array_filter([
            $data['FirstName'] ?? '', $data['MiddleName'] ?? '', $data['LastName'] ?? '',
        ], fn ($part) => $part !== '' && $part !== null));
        return new C2bPayment(
            receipt: $data['TransID'],
            amount: (float) $data['TransAmount'],
            shortCode: (string) ($data['BusinessShortCode'] ?? ''),
            accountReference: ($data['BillRefNumber'] ?? '') !== '' ? (string) $data['BillRefNumber'] : null,
            paidAt: isset($data['TransTime']) ? Format::parseTimestamp((string) $data['TransTime']) : null,
            payerMsisdn: ($data['MSISDN'] ?? '') !== '' ? (string) $data['MSISDN'] : null,
            payerName: $name,
            raw: $data,
        );
    }
}
