<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/** Sends one HTTP request. Swap in your own (for example a PSR-18 adapter) if you need to. */
interface Transport
{
    /**
     * @param array<string, string> $headers
     * @return array{status: int, headers: array<string, string>, body: string}
     */
    public function send(string $method, string $url, array $headers, ?string $body, float $timeout): array;
}
