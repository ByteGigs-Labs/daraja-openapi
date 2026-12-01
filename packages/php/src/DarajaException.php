<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/** Daraja answered with an error, or could not be reached. */
class DarajaException extends \RuntimeException
{
    public function __construct(
        string $message,
        public readonly ?int $status = null,
        public readonly ?string $errorCode = null,
        public readonly ?string $requestId = null,
        public readonly ?float $retryAfter = null,
        public readonly ?string $body = null,
        ?\Throwable $previous = null,
    ) {
        parent::__construct($message, 0, $previous);
    }

    /** The customer hasn't answered the STK prompt yet. */
    public function isPending(): bool
    {
        return $this->errorCode === '500.001.1001';
    }

    public function isRateLimited(): bool
    {
        return $this->status === 429;
    }

    /** Your Daraja app doesn't include this API product. */
    public function isProductMissing(): bool
    {
        return $this->status === 401 && str_contains(strtolower($this->getMessage()), 'no apiproduct match');
    }
}
