<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/** Keeps tokens for the life of this PHP process. */
final class InMemoryTokenStore implements TokenStore
{
    /** @var array<string, array{0: string, 1: int}> */
    private array $tokens = [];

    public function get(string $key): ?array
    {
        return $this->tokens[$key] ?? null;
    }

    public function put(string $key, string $token, int $expiresAt): void
    {
        $this->tokens[$key] = [$token, $expiresAt];
    }

    public function forget(string $key): void
    {
        unset($this->tokens[$key]);
    }
}
