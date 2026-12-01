<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

final class AsyncResult
{
    /** @param array<string, string|int|float> $params */
    public function __construct(
        public readonly bool $ok,
        public readonly int|string $resultCode,
        public readonly string $resultDesc,
        public readonly string $conversationId,
        public readonly string $originatorConversationId,
        public readonly ?string $transactionId,
        public readonly array $params,
        public readonly array $raw,
    ) {
    }

    /** @return list<AccountBalance> */
    public function accountBalances(): array
    {
        return Callbacks::accountBalances($this->params['AccountBalance'] ?? null);
    }
}
