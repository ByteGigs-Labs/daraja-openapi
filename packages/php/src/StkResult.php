<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

final class StkResult
{
    public function __construct(
        public readonly string $merchantRequestId,
        public readonly string $checkoutRequestId,
        public readonly int $resultCode,
        public readonly string $resultDesc,
        public readonly ?float $amount,
        public readonly ?string $receipt,
        public readonly ?string $phone,
        public readonly ?\DateTimeImmutable $paidAt,
        public readonly array $raw,
    ) {
    }

    public function isPaid(): bool
    {
        return $this->resultCode === 0;
    }

    public function meaning(): string
    {
        return Callbacks::describe($this->resultCode);
    }
}
