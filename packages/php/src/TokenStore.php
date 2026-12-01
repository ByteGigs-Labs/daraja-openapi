<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/**
 * Where access tokens are kept between requests. PHP usually starts fresh for
 * every web request, so store tokens somewhere shared (APCu, Redis, your
 * framework's cache) to avoid asking Daraja for a new one each time.
 */
interface TokenStore
{
    /** @return array{0: string, 1: int}|null the token and its expiry (Unix time) */
    public function get(string $key): ?array;

    public function put(string $key, string $token, int $expiresAt): void;

    public function forget(string $key): void;
}
