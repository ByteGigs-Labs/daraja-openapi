<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

final class AccountBalance
{
    public function __construct(
        public readonly string $account,
        public readonly string $currency,
        public readonly float $available,
        public readonly float $reserved,
        public readonly float $uncleared,
        public readonly float $locked,
    ) {
    }
}
