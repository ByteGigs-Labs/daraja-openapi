<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/** Your input was rejected before anything was sent. */
final class ValidationException extends DarajaException
{
    public function __construct(public readonly string $field, string $reason)
    {
        parent::__construct("{$field}: {$reason}");
    }
}
