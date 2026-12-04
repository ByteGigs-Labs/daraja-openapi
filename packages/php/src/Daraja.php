<?php

declare(strict_types=1);

namespace ByteGigs\Daraja;

/**
 * A client for Safaricom's Daraja (M-PESA) API, built from the daraja-openapi
 * spec. STK Push and payouts are never retried automatically: a retry could
 * charge or pay a customer twice.
 */
final class Daraja
{
    public const SANDBOX = 'https://sandbox.safaricom.co.ke';
    public const PRODUCTION = 'https://api.safaricom.co.ke';
    private const REFRESH_MARGIN = 60;
    /** STK Push Query's ResultCode while M-PESA is still processing a payment (seen in the sandbox, December 2026). */
    private const STILL_PROCESSING_RESULT = 4999;
    private const QR_CODES = ['till' => 'BG', 'agent' => 'WA', 'paybill' => 'PB', 'phone' => 'SM', 'business' => 'SB'];

    public readonly string $baseUrl;
    private readonly string $basic;
    private readonly string $tokenKey;
    private readonly TokenStore $tokens;
    private readonly Transport $transport;
    private ?string $credential;

    /**
     * @param string $environment "sandbox" or "production"; ignored when $baseUrl is set
     */
    public function __construct(
        string $consumerKey,
        #[\SensitiveParameter] string $consumerSecret,
        string $environment = 'sandbox',
        ?string $baseUrl = null,
        public readonly ?string $shortCode = null,
        #[\SensitiveParameter] private readonly ?string $passkey = null,
        public readonly ?string $initiatorName = null,
        #[\SensitiveParameter] private readonly ?string $initiatorPassword = null,
        private readonly ?string $certificate = null,
        #[\SensitiveParameter] ?string $securityCredential = null,
        ?TokenStore $tokenStore = null,
        ?Transport $transport = null,
        private readonly float $timeout = 30.0,
    ) {
        if ($consumerKey === '' || $consumerSecret === '') {
            throw new ValidationException('consumerKey', 'and consumerSecret are required');
        }
        if ($baseUrl === null && !in_array($environment, ['sandbox', 'production'], true)) {
            throw new ValidationException('environment', 'must be "sandbox" or "production"');
        }
        $this->baseUrl = Format::baseUrl($baseUrl ?? ($environment === 'production' ? self::PRODUCTION : self::SANDBOX));
        $this->basic = base64_encode("{$consumerKey}:{$consumerSecret}");
        // One token per app and environment; the key never contains the secret itself.
        $this->tokenKey = 'daraja.token.' . hash('sha256', $this->baseUrl . "\0" . $consumerKey . "\0" . $consumerSecret);
        $this->tokens = $tokenStore ?? new InMemoryTokenStore();
        $this->transport = $transport ?? new CurlTransport();
        $this->credential = $securityCredential;
    }

    public function __debugInfo(): array
    {
        return ['baseUrl' => $this->baseUrl, 'shortCode' => $this->shortCode, 'initiatorName' => $this->initiatorName];
    }

    /** A cached access token, refreshed a minute before it expires. */
    public function accessToken(): string
    {
        $cached = $this->tokens->get($this->tokenKey);
        if ($cached !== null && $cached[1] - time() > self::REFRESH_MARGIN) {
            return $cached[0];
        }
        $response = $this->request('GET', '/oauth/v1/generate?grant_type=client_credentials', [
            'Authorization' => "Basic {$this->basic}",
        ]);
        $data = $this->json($response);
        if (!is_string($data['access_token'] ?? null) || $data['access_token'] === '') {
            throw new DarajaException('Daraja returned no access token', 200);
        }
        $this->tokens->put($this->tokenKey, $data['access_token'], time() + (int) ($data['expires_in'] ?? 0));
        return $data['access_token'];
    }

    /** Sends the M-PESA PIN prompt to the customer's phone. */
    public function stkPush(
        int $amount,
        string $phone,
        string $callbackUrl,
        string $accountReference,
        string $description,
        string $transactionType = 'paybill',
        ?string $partyB = null,
        ?string $shortCode = null,
        #[\SensitiveParameter] ?string $passkey = null,
    ): array {
        [$code, $key] = $this->stkCredentials($shortCode, $passkey);
        $msisdn = Format::phone($phone);
        $timestamp = Format::timestamp();
        return $this->json($this->post('/mpesa/stkpush/v1/processrequest', [
            'BusinessShortCode' => $code,
            'Password' => Format::stkPassword($code, $key, $timestamp),
            'Timestamp' => $timestamp,
            'TransactionType' => $transactionType === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
            'Amount' => Format::amount($amount),
            'PartyA' => $msisdn,
            'PartyB' => Format::shortCode($partyB ?? $code, 'partyB'),
            'PhoneNumber' => $msisdn,
            'CallBackURL' => Format::url($callbackUrl, 'callbackUrl', $this->allowsHttp()),
            'AccountReference' => Format::text($accountReference, 'accountReference', 12),
            'TransactionDesc' => Format::text($description, 'description', 13),
        ]));
    }

    public function stkQuery(
        string $checkoutRequestId,
        ?string $shortCode = null,
        #[\SensitiveParameter] ?string $passkey = null,
    ): StkStatus {
        [$code, $key] = $this->stkCredentials($shortCode, $passkey);
        $timestamp = Format::timestamp();
        try {
            $data = $this->json($this->post('/mpesa/stkpushquery/v1/query', [
                'BusinessShortCode' => $code,
                'Password' => Format::stkPassword($code, $key, $timestamp),
                'Timestamp' => $timestamp,
                'CheckoutRequestID' => Format::text($checkoutRequestId, 'checkoutRequestId', 64),
            ]));
        } catch (DarajaException $error) {
            if ($error->isPending()) {
                return new StkStatus('pending');
            }
            throw $error;
        }
        $result = (int) ($data['ResultCode'] ?? -1);
        if ($result === self::STILL_PROCESSING_RESULT) {
            // M-PESA is still processing the payment: not a final answer, keep waiting.
            return new StkStatus('pending');
        }
        return new StkStatus($result === 0 ? 'paid' : 'failed', $result, (string) ($data['ResultDesc'] ?? ''));
    }

    /**
     * Polls until the customer answers or $timeout seconds pass, backing off on HTTP 429.
     * Blocks the PHP process: prefer the callback, or a queued job, inside web requests.
     */
    public function waitForStkResult(
        string $checkoutRequestId,
        float $timeout = 90,
        float $interval = 5,
        float $initialDelay = 3,
        ?string $shortCode = null,
        #[\SensitiveParameter] ?string $passkey = null,
    ): StkStatus {
        $deadline = microtime(true) + $timeout;
        $base = $wait = max(1.0, $interval);
        usleep((int) (max(0.0, min($initialDelay, $deadline - microtime(true))) * 1e6));
        while (true) {
            try {
                $status = $this->stkQuery($checkoutRequestId, $shortCode, $passkey);
                $wait = $base;
            } catch (DarajaException $error) {
                if (!$error->isRateLimited()) {
                    throw $error;
                }
                $wait = min(30.0, max($error->retryAfter ?? 0.0, $wait * 2));
                $status = new StkStatus('pending');
            }
            if ($status->state !== 'pending' || microtime(true) + $wait > $deadline) {
                return $status;
            }
            usleep((int) ($wait * 1e6));
        }
    }

    /** Registers where M-PESA sends customer payments made to your shortcode. */
    public function c2bRegisterUrls(
        string $confirmationUrl,
        string $validationUrl,
        string $onValidationTimeout = 'Completed',
        ?string $shortCode = null,
    ): array {
        if (!in_array($onValidationTimeout, ['Completed', 'Cancelled'], true)) {
            throw new ValidationException('onValidationTimeout', 'must be "Completed" or "Cancelled"');
        }
        return $this->json($this->post('/mpesa/c2b/v2/registerurl', [
            'ShortCode' => $this->code($shortCode),
            'ResponseType' => $onValidationTimeout,
            'ConfirmationURL' => Format::url($confirmationUrl, 'confirmationUrl', $this->allowsHttp()),
            'ValidationURL' => Format::url($validationUrl, 'validationUrl', $this->allowsHttp()),
        ]));
    }

    /** Sandbox only: makes Daraja send your C2B callbacks as if a customer paid. */
    public function c2bSimulate(
        int $amount,
        string $phone,
        ?string $accountReference = null,
        string $kind = 'paybill',
        ?string $shortCode = null,
    ): array {
        if (parse_url($this->baseUrl, PHP_URL_HOST) === parse_url(self::PRODUCTION, PHP_URL_HOST)) {
            throw new ValidationException('environment', 'C2B simulate works only in the sandbox');
        }
        $body = [
            'ShortCode' => $this->code($shortCode),
            'CommandID' => $kind === 'till' ? 'CustomerBuyGoodsOnline' : 'CustomerPayBillOnline',
            'Amount' => Format::amount($amount),
            'Msisdn' => Format::phone($phone),
        ];
        if ($accountReference !== null && $accountReference !== '') {
            $body['BillRefNumber'] = Format::text($accountReference, 'accountReference', 20);
        }
        return $this->json($this->post('/mpesa/c2b/v2/simulate', $body));
    }

    /** Pays a customer. Reuse $originatorConversationId on retries so you never pay twice. */
    public function b2cPayment(
        string $originatorConversationId,
        int $amount,
        string $phone,
        string $remarks,
        string $resultUrl,
        string $timeoutUrl,
        string $commandId = 'BusinessPayment',
        ?string $occasion = null,
        ?string $shortCode = null,
    ): array {
        if (!in_array($commandId, ['SalaryPayment', 'BusinessPayment', 'PromotionPayment'], true)) {
            throw new ValidationException('commandId', 'must be SalaryPayment, BusinessPayment or PromotionPayment');
        }
        [$name, $credential] = $this->initiator();
        $body = [
            'OriginatorConversationID' => Format::text($originatorConversationId, 'originatorConversationId', 64),
            'InitiatorName' => $name,
            'SecurityCredential' => $credential,
            'CommandID' => $commandId,
            'Amount' => Format::amount($amount, 10),
            'PartyA' => $this->code($shortCode),
            'PartyB' => Format::phone($phone),
            'Remarks' => $this->remarks($remarks),
        ] + $this->resultUrls($resultUrl, $timeoutUrl);
        if ($occasion !== null && $occasion !== '') {
            $body['Occassion'] = Format::text($occasion, 'occasion', 100);
        }
        return $this->json($this->post('/mpesa/b2c/v3/paymentrequest', $body));
    }

    /** Pays another business's paybill (default) or till. */
    public function b2bPayment(
        int $amount,
        string $to,
        string $accountReference,
        string $remarks,
        string $resultUrl,
        string $timeoutUrl,
        string $kind = 'paybill',
        ?string $requester = null,
        ?string $shortCode = null,
    ): array {
        [$name, $credential] = $this->initiator();
        $body = [
            'Initiator' => $name,
            'SecurityCredential' => $credential,
            'CommandID' => $kind === 'till' ? 'BusinessBuyGoods' : 'BusinessPayBill',
            'SenderIdentifierType' => '4',
            'RecieverIdentifierType' => '4',
            'Amount' => Format::amount($amount),
            'PartyA' => $this->code($shortCode),
            'PartyB' => Format::shortCode($to, 'to'),
            'AccountReference' => Format::text($accountReference, 'accountReference', 13),
            'Remarks' => $this->remarks($remarks),
        ] + $this->resultUrls($resultUrl, $timeoutUrl);
        if ($requester !== null && $requester !== '') {
            $body['Requester'] = Format::phone($requester);
        }
        return $this->json($this->post('/mpesa/b2b/v1/paymentrequest', $body));
    }

    /** Reverses a payment your shortcode received, by its M-PESA receipt. */
    public function reversal(
        string $transactionId,
        int $amount,
        string $remarks,
        string $resultUrl,
        string $timeoutUrl,
        ?string $shortCode = null,
    ): array {
        [$name, $credential] = $this->initiator();
        return $this->json($this->post('/mpesa/reversal/v1/request', [
            'Initiator' => $name,
            'SecurityCredential' => $credential,
            'CommandID' => 'TransactionReversal',
            'TransactionID' => Format::text($transactionId, 'transactionId', 20),
            'Amount' => Format::amount($amount),
            'ReceiverParty' => $this->code($shortCode),
            'RecieverIdentifierType' => '11',
            'Remarks' => $this->remarks($remarks),
        ] + $this->resultUrls($resultUrl, $timeoutUrl)));
    }

    /** Looks up a transaction by receipt, or a B2C payment by your OriginatorConversationID. */
    public function transactionStatus(
        string $remarks,
        string $resultUrl,
        string $timeoutUrl,
        ?string $transactionId = null,
        ?string $originatorConversationId = null,
        ?string $shortCode = null,
    ): array {
        [$name, $credential] = $this->initiator();
        $body = [
            'Initiator' => $name,
            'SecurityCredential' => $credential,
            'CommandID' => 'TransactionStatusQuery',
            'PartyA' => $this->code($shortCode),
            'IdentifierType' => '4',
            'Remarks' => $this->remarks($remarks),
        ] + $this->resultUrls($resultUrl, $timeoutUrl);
        if ($transactionId !== null && $transactionId !== '') {
            $body['TransactionID'] = Format::text($transactionId, 'transactionId', 20);
        } elseif ($originatorConversationId !== null && $originatorConversationId !== '') {
            $body['OriginatorConversationID'] = Format::text($originatorConversationId, 'originatorConversationId', 64);
        } else {
            throw new ValidationException('transactionId', 'or originatorConversationId is required');
        }
        return $this->json($this->post('/mpesa/transactionstatus/v1/query', $body));
    }

    /** Requests your shortcode's balances; read them with Callbacks::asyncResult()->accountBalances(). */
    public function accountBalance(
        string $remarks,
        string $resultUrl,
        string $timeoutUrl,
        string $kind = 'shortcode',
        ?string $shortCode = null,
    ): array {
        [$name, $credential] = $this->initiator();
        return $this->json($this->post('/mpesa/accountbalance/v1/query', [
            'Initiator' => $name,
            'SecurityCredential' => $credential,
            'CommandID' => 'AccountBalance',
            'PartyA' => $this->code($shortCode),
            'IdentifierType' => $kind === 'till' ? '2' : '4',
            'Remarks' => $this->remarks($remarks),
        ] + $this->resultUrls($resultUrl, $timeoutUrl)));
    }

    /** Returns the QR code as PNG bytes. $kind: till, agent, paybill, phone or business. */
    public function dynamicQr(
        string $merchantName,
        string $reference,
        int $amount,
        string $kind,
        string $to,
        int $size = 300,
    ): string {
        $code = self::QR_CODES[$kind] ?? null;
        if ($code === null) {
            throw new ValidationException('kind', 'must be till, agent, paybill, phone or business');
        }
        if ($size < 100 || $size > 2000) {
            throw new ValidationException('size', 'must be between 100 and 2000 pixels');
        }
        $data = $this->json($this->post('/mpesa/qrcode/v1/generate', [
            'MerchantName' => Format::text($merchantName, 'merchantName', 50),
            'RefNo' => Format::text($reference, 'reference', 20),
            'Amount' => Format::amount($amount),
            'TrxCode' => $code,
            'CPI' => $kind === 'phone' ? Format::phone($to) : Format::shortCode($to, 'to'),
            'Size' => (string) $size,
        ]));
        $png = base64_decode((string) ($data['QRCode'] ?? ''), true);
        if ($png === false || $png === '') {
            throw new DarajaException('Daraja returned an unreadable QR code', 200);
        }
        return $png;
    }

    // --- internals --------------------------------------------------------------

    private function allowsHttp(): bool
    {
        return in_array(parse_url($this->baseUrl, PHP_URL_HOST), Format::LOCAL_HOSTS, true);
    }

    private function code(?string $shortCode): string
    {
        return Format::shortCode($shortCode ?? $this->shortCode);
    }

    /** @return array{0: string, 1: string} */
    private function stkCredentials(?string $shortCode, ?string $passkey): array
    {
        $key = $passkey ?? $this->passkey;
        if ($key === null || $key === '') {
            throw new ValidationException('passkey', 'is required (set it on the client or per call)');
        }
        return [$this->code($shortCode), $key];
    }

    /** @return array{0: string, 1: string} */
    private function initiator(): array
    {
        if ($this->initiatorName === null || $this->initiatorName === '') {
            throw new ValidationException('initiatorName', 'is required for this API');
        }
        if ($this->credential === null) {
            if ($this->initiatorPassword === null || $this->certificate === null) {
                throw new ValidationException(
                    'securityCredential',
                    "set securityCredential, or initiatorPassword and Safaricom's certificate",
                );
            }
            $this->credential = Format::securityCredential($this->initiatorPassword, $this->certificate);
        }
        return [$this->initiatorName, $this->credential];
    }

    private function remarks(string $value): string
    {
        return Format::text($value, 'remarks', 100, 2);
    }

    /** @return array{ResultURL: string, QueueTimeOutURL: string} */
    private function resultUrls(string $resultUrl, string $timeoutUrl): array
    {
        return [
            'ResultURL' => Format::url($resultUrl, 'resultUrl', $this->allowsHttp()),
            'QueueTimeOutURL' => Format::url($timeoutUrl, 'timeoutUrl', $this->allowsHttp()),
        ];
    }

    /** @param array<string, string> $headers */
    private function request(string $method, string $path, array $headers, ?array $body = null): array
    {
        $headers['Accept'] = 'application/json';
        if ($body !== null) {
            $headers['Content-Type'] = 'application/json';
        }
        return $this->transport->send(
            $method,
            $this->baseUrl . $path,
            $headers,
            $body === null ? null : json_encode($body, JSON_THROW_ON_ERROR | JSON_UNESCAPED_SLASHES),
            $this->timeout,
        );
    }

    private function post(string $path, array $body): array
    {
        $response = $this->request('POST', $path, ['Authorization' => 'Bearer ' . $this->accessToken()], $body);
        if ($response['status'] === 401) {
            $this->tokens->forget($this->tokenKey);
        }
        return $response;
    }

    /** @param array{status: int, headers: array<string, string>, body: string} $response */
    private function json(array $response): array
    {
        $data = json_decode($response['body'], true);
        if ($response['status'] !== 200) {
            $data = is_array($data) ? $data : [];
            $retry = $response['headers']['retry-after'] ?? null;
            throw new DarajaException(
                (string) ($data['errorMessage'] ?? $data['ResultDesc'] ?? "Daraja returned HTTP {$response['status']}"),
                $response['status'],
                isset($data['errorCode']) ? (string) $data['errorCode'] : null,
                isset($data['requestId']) ? (string) $data['requestId'] : null,
                is_numeric($retry) ? (float) $retry : null,
                substr($response['body'], 0, 2000),
            );
        }
        if (!is_array($data)) {
            throw new DarajaException('Daraja returned an unexpected body', 200, body: substr($response['body'], 0, 2000));
        }
        return $data;
    }
}
