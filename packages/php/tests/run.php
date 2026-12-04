<?php
// Dependency-free tests: php tests/run.php
// Starts @bytegigs/daraja-mock (or uses DARAJA_MOCK_URL) and a callback receiver.

declare(strict_types=1);

use ByteGigs\Daraja\Callbacks;
use ByteGigs\Daraja\Daraja;
use ByteGigs\Daraja\DarajaException;
use ByteGigs\Daraja\Format;
use ByteGigs\Daraja\InMemoryTokenStore;
use ByteGigs\Daraja\ValidationException;

spl_autoload_register(static function (string $class): void {
    $prefix = 'ByteGigs\\Daraja\\';
    if (str_starts_with($class, $prefix)) {
        require __DIR__ . '/../src/' . substr($class, strlen($prefix)) . '.php';
    }
});

const PASSKEY = 'bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919';
$passed = 0;
$failed = [];

function check(bool $condition, string $what): void
{
    if (!$condition) {
        throw new RuntimeException("expected: {$what}");
    }
}

function throws(string $class, callable $fn, string $match = ''): void
{
    try {
        $fn();
    } catch (Throwable $error) {
        check($error instanceof $class, "{$class}, got " . get_class($error) . ': ' . $error->getMessage());
        check($match === '' || str_contains($error->getMessage(), $match), "message containing '{$match}', got '{$error->getMessage()}'");
        return;
    }
    throw new RuntimeException("expected {$class} to be thrown");
}

function test(string $name, callable $fn): void
{
    global $passed, $failed;
    try {
        $fn();
        $passed++;
        echo "  ✓ {$name}\n";
    } catch (Throwable $error) {
        $failed[] = $name;
        echo "  ✗ {$name}\n    {$error->getMessage()}\n";
    }
}

function freePort(): int
{
    $socket = stream_socket_server('tcp://127.0.0.1:0');
    $port = (int) substr(strrchr(stream_socket_get_name($socket, false), ':'), 1);
    fclose($socket);
    return $port;
}

function waitFor(int $port): void
{
    for ($i = 0; $i < 100; $i++) {
        $connection = @fsockopen('127.0.0.1', $port, $errno, $errstr, 0.2);
        if ($connection) {
            fclose($connection);
            return;
        }
        usleep(50000);
    }
    throw new RuntimeException("nothing listening on {$port}");
}

// --- start the mock and the receiver --------------------------------------------
$processes = [];
$mockUrl = getenv('DARAJA_MOCK_URL') ?: null;
if ($mockUrl === null) {
    $port = freePort();
    $cli = realpath(__DIR__ . '/../../mock/dist/cli.js');
    if ($cli === false) {
        fwrite(STDERR, "Build the mock first: npm run build -w packages/mock\n");
        exit(1);
    }
    $processes[] = proc_open(['node', $cli, '--port', (string) $port, '--delay', '50', '--quiet'], [], $pipes);
    waitFor($port);
    $mockUrl = "http://127.0.0.1:{$port}";
}
$log = tempnam(sys_get_temp_dir(), 'daraja-receiver');
$receiverPort = freePort();
$processes[] = proc_open(
    [PHP_BINARY, '-S', "127.0.0.1:{$receiverPort}", __DIR__ . '/receiver.php'],
    [1 => ['file', '/dev/null', 'w'], 2 => ['file', '/dev/null', 'w']],
    $pipes,
    null,
    ['RECEIVER_LOG' => $log],
);
waitFor($receiverPort);
$receiver = "http://127.0.0.1:{$receiverPort}";
register_shutdown_function(static function () use (&$processes, $log): void {
    foreach ($processes as $process) {
        proc_terminate($process);
    }
    @unlink($log);
});

$taken = 0;
function nextCallback(float $timeout = 5.0): array
{
    global $log, $taken;
    $deadline = microtime(true) + $timeout;
    while (microtime(true) < $deadline) {
        $lines = array_values(array_filter(explode("\n", (string) file_get_contents($log))));
        if (count($lines) > $taken) {
            return json_decode($lines[$taken++], true);
        }
        usleep(50000);
    }
    throw new RuntimeException('no callback arrived');
}

// A throwaway certificate stands in for Safaricom's, so the credential can be decrypted.
$key = openssl_pkey_new(['private_key_bits' => 2048, 'private_key_type' => OPENSSL_KEYTYPE_RSA]);
$csr = openssl_csr_new(['commonName' => 'daraja-test'], $key);
openssl_x509_export(openssl_csr_sign($csr, null, $key, 1), $certificate);

$daraja = new Daraja(
    'mock-consumer-key',
    'mock-consumer-secret',
    baseUrl: $mockUrl,
    shortCode: '174379',
    passkey: PASSKEY,
    initiatorName: 'testapi',
    initiatorPassword: 'Safaricom123!!',
    certificate: $certificate,
);
$urls = ['resultUrl' => "{$receiver}/result", 'timeoutUrl' => "{$receiver}/timeout"];

echo "Formats\n";
test('timestamps are Kenyan time', function (): void {
    $moment = new DateTimeImmutable('2026-11-30 07:10:00', new DateTimeZone('UTC'));
    check(Format::timestamp($moment) === '20261130101000', 'EAT timestamp');
    check(Format::parseTimestamp('20261130101000')?->getTimestamp() === $moment->getTimestamp(), 'round trip');
    check(Format::parseTimestamp(20261130101000)?->getTimestamp() === $moment->getTimestamp(), 'numeric round trip');
    check(Format::parseTimestamp('20261332101000') === null, 'invalid month rejected');
});
test('STK password matches the other SDKs', function (): void {
    check(Format::stkPassword('174379', PASSKEY, '20261130101000') === 'MTc0Mzc5YmZiMjc5ZjlhYTliZGJjZjE1OGU5N2RkNzFhNDY3Y2QyZTBjODkzMDU5YjEwZjc4ZTZiNzJhZGExZWQyYzkxOTIwMjYxMTMwMTAxMDAw', 'same password');
});
test('phones normalise', function (): void {
    foreach (['0712 345 678', '+254 712 345 678', '712345678', '254712345678', '(0712) 345-678'] as $raw) {
        check(Format::phone($raw) === '254712345678', $raw);
    }
    foreach (['0812345678', '12345', '07123456789', ''] as $raw) {
        throws(ValidationException::class, fn () => Format::phone($raw));
    }
});
test('security credential decrypts with the private key', function () use ($certificate, $key): void {
    $credential = Format::securityCredential('Safaricom123!!', $certificate);
    openssl_private_decrypt(base64_decode($credential), $plain, $key, OPENSSL_PKCS1_PADDING);
    check($plain === 'Safaricom123!!', 'round trip');
    check(Format::securityCredential('Safaricom123!!', $certificate) !== $credential, 'random padding');
    throws(ValidationException::class, fn () => Format::securityCredential('x', 'not a certificate'));
});

echo "Callbacks\n";
test('paid STK callback', function (): void {
    $result = Callbacks::stk('{"Body":{"stkCallback":{"MerchantRequestID":"m","CheckoutRequestID":"ws_CO_1","ResultCode":0,"ResultDesc":"ok","CallbackMetadata":{"Item":[{"Name":"Amount","Value":1},{"Name":"MpesaReceiptNumber","Value":"TKU3XXXXXX"},{"Name":"Balance"},{"Name":"TransactionDate","Value":20261130101012},{"Name":"PhoneNumber","Value":254708374149}]}}}}');
    check($result !== null && $result->isPaid() && $result->amount === 1.0 && $result->receipt === 'TKU3XXXXXX', 'paid');
    check($result->phone === '254708374149' && Format::timestamp($result->paidAt) === '20261130101012', 'phone and date');
    $cancelled = Callbacks::stk(['Body' => ['stkCallback' => ['CheckoutRequestID' => 'c', 'ResultCode' => 1032, 'ResultDesc' => 'x']]]);
    check($cancelled?->meaning() === 'The customer cancelled the payment', 'cancelled');
    check(Callbacks::stk('{"hello":"world"}') === null && Callbacks::stk('not json') === null, 'junk');
});
test('async result with one parameter', function (): void {
    $result = Callbacks::asyncResult(['Result' => ['ResultType' => 0, 'ResultCode' => '0', 'ResultDesc' => 'ok', 'OriginatorConversationID' => 'o', 'ConversationID' => 'c', 'TransactionID' => '', 'ResultParameters' => ['ResultParameter' => ['Key' => 'AccountBalance', 'Value' => 'Working Account|KES|46713.00|46713.00|0.00|0.00&Charges|KES|-220.00|-220.00|0.00|0.00']]]]);
    check($result !== null && $result->ok && $result->transactionId === null, 'ok');
    check(array_map(fn ($b) => $b->available, $result->accountBalances()) === [46713.0, -220.0], 'balances');
});

echo "Client against the mock\n";
test('token is cached and secrets stay out of var_dump', function () use ($daraja): void {
    check($daraja->accessToken() === $daraja->accessToken(), 'same token');
    ob_start();
    var_dump($daraja);
    $dump = (string) ob_get_clean();
    check(!str_contains($dump, 'mock-consumer-secret') && !str_contains($dump, 'Safaricom123'), 'no secrets');
});
test('a shared token store saves token requests', function () use ($mockUrl): void {
    $store = new InMemoryTokenStore();
    $a = new Daraja('mock-consumer-key', 'mock-consumer-secret', baseUrl: $mockUrl, tokenStore: $store);
    $b = new Daraja('mock-consumer-key', 'mock-consumer-secret', baseUrl: $mockUrl, tokenStore: $store);
    check($a->accessToken() === $b->accessToken(), 'shared');
});
test('wrong credentials', function () use ($mockUrl): void {
    throws(DarajaException::class, fn () => (new Daraja('nope', 'nope', baseUrl: $mockUrl))->accessToken());
});
test('ResultCode 4999 means still processing, not failed', function () use ($daraja, $receiver): void {
    $push = $daraja->stkPush(10, '254700000006', "{$receiver}/cb", 'INV-6', 'Processing');
    check($daraja->stkQuery($push['CheckoutRequestID'])->state === 'pending', '4999 is pending');
    nextCallback();
    $status = $daraja->waitForStkResult($push['CheckoutRequestID'], timeout: 10, interval: 1, initialDelay: 0.1);
    check($status->isPaid(), 'then paid');
});
test('paid STK push, its callback and the query', function () use ($daraja, $receiver): void {
    $push = $daraja->stkPush(10, '0708 374 149', "{$receiver}/cb", 'INV-1', 'PHP test');
    check(($push['ResponseCode'] ?? null) === '0' && isset($push['CheckoutRequestID']), 'accepted');
    $callback = nextCallback();
    check($callback['path'] === '/cb', 'callback path');
    $result = Callbacks::stk($callback['body']);
    check($result?->isPaid() && $result->checkoutRequestId === $push['CheckoutRequestID'], 'paid callback');
    $status = $daraja->waitForStkResult($push['CheckoutRequestID'], timeout: 10, interval: 1, initialDelay: 0.1);
    check($status->isPaid(), 'query says paid');
});
test('cancelled STK push', function () use ($daraja, $receiver): void {
    $push = $daraja->stkPush(10, '254700000001', "{$receiver}/cb", 'INV-2', 'PHP test');
    nextCallback();
    $status = $daraja->waitForStkResult($push['CheckoutRequestID'], timeout: 10, interval: 1, initialDelay: 0.1);
    check($status->state === 'failed' && $status->resultCode === 1032, 'failed 1032');
});
test('bad input never leaves', function () use ($daraja): void {
    throws(ValidationException::class, fn () => $daraja->stkPush(10, '0708374149', 'https://e.com/cb', 'INV-1', 'far too long a description'), 'description');
    throws(ValidationException::class, fn () => $daraja->stkPush(10, '0708374149', 'ftp://e.com/cb', 'INV-1', 'x'), 'https');
});
test('B2C pays, then a queue timeout', function () use ($daraja, $urls): void {
    $accepted = $daraja->b2cPayment('order-77-refund', 150, '0708374149', 'Refund order 77', ...$urls, shortCode: '600996');
    check($accepted['OriginatorConversationID'] === 'order-77-refund', 'echoes our id');
    $callback = nextCallback();
    $result = Callbacks::asyncResult($callback['body']);
    check($callback['path'] === '/result' && $result?->ok && $result->params['TransactionAmount'] === 150, 'paid');
    $daraja->b2cPayment('b', 100, '254700000005', 'Payout', ...$urls);
    check(nextCallback()['path'] === '/timeout', 'timeout');
});
test('C2B payment, then status and reversal', function () use ($daraja, $receiver, $urls): void {
    $daraja->c2bRegisterUrls("{$receiver}/c2b/confirm", "{$receiver}/c2b/validate", shortCode: '600996');
    $daraja->c2bSimulate(250, '0708374149', 'INV-1001', shortCode: '600996');
    $payment = Callbacks::c2b(nextCallback()['body']);
    check($payment?->amount === 250.0 && $payment->accountReference === 'INV-1001', 'c2b payment');
    $daraja->transactionStatus('Confirm', ...$urls, transactionId: $payment->receipt);
    check(Callbacks::asyncResult(nextCallback()['body'])?->params['TransactionStatus'] === 'Completed', 'status');
    $daraja->reversal($payment->receipt, 250, 'Paid twice', ...$urls);
    check(Callbacks::asyncResult(nextCallback()['body'])?->params['OriginalTransactionID'] === $payment->receipt, 'reversed');
});
test('B2B, balance and QR', function () use ($daraja, $urls): void {
    $daraja->b2bPayment(1000, '600000', 'SUP-2201', 'Stock', ...$urls);
    check(Callbacks::asyncResult(nextCallback()['body'])?->ok === true, 'b2b');
    $daraja->accountBalance('Daily balance', ...$urls);
    $balances = Callbacks::asyncResult(nextCallback()['body'])?->accountBalances() ?? [];
    check(count(array_filter($balances, fn ($b) => $b->account === 'Utility Account' && $b->available === 49217.0)) === 1, 'balance');
    check(substr($daraja->dynamicQr('Mama Mboga', 'INV-1', 250, 'till', '174379'), 0, 4) === "\x89PNG", 'png');
});
test('production refuses simulate', function (): void {
    $live = new Daraja('k', 's', environment: 'production', shortCode: '600996');
    throws(ValidationException::class, fn () => $live->c2bSimulate(1, '0708374149'), 'sandbox');
});
test('unreachable Daraja is a DarajaException', function (): void {
    throws(DarajaException::class, fn () => (new Daraja('k', 's', baseUrl: 'http://127.0.0.1:1'))->accessToken(), 'reach');
});

echo "Hardening\n";
test('base URL must be https except locally', function (): void {
    throws(ValidationException::class, fn () => new Daraja('k', 's', baseUrl: 'http://evil.example'), 'https');
    throws(ValidationException::class, fn () => new Daraja('k', 's', baseUrl: 'https://u:p@sandbox.safaricom.co.ke'), 'credentials');
    throws(ValidationException::class, fn () => new Daraja('k', 's', environment: 'prod'), 'sandbox');
    check((new Daraja('k', 's', baseUrl: 'http://127.0.0.1:4010///'))->baseUrl === 'http://127.0.0.1:4010', 'trimmed');
});

echo "\n{$passed} passed, " . count($failed) . " failed\n";
exit($failed === [] ? 0 : 1);
