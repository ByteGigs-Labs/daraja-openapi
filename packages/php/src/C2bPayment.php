<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

final class C2bPayment
{
    public function __construct(
        public readonly string $receipt,
        public readonly float $amount,
        public readonly string $shortCode,
        public readonly ?string $accountReference,
        public readonly ?\DateTimeImmutable $paidAt,
        public readonly ?string $payerMsisdn,
        public readonly string $payerName,
        public readonly array $raw,
    ) {
    }
}
