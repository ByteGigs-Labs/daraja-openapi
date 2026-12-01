<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

final class StkStatus
{
    public function __construct(
        /** "pending", "paid" or "failed" */
        public readonly string $state,
        public readonly ?int $resultCode = null,
        public readonly string $resultDesc = '',
    ) {
    }

    public function isPaid(): bool
    {
        return $this->state === 'paid';
    }

    public function meaning(): string
    {
        return $this->resultCode === null ? 'Waiting for the customer' : Callbacks::describe($this->resultCode);
    }
}
