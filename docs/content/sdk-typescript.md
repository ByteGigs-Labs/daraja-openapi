# TypeScript

`@bytegigs/daraja` is a typed client for Node.js 20 and later, with no runtime dependencies. Its types are generated from the spec.

```bash
npm install @bytegigs/daraja
```

## Create a client

```ts
import { Daraja } from "@bytegigs/daraja";

const daraja = new Daraja({
  consumerKey: process.env.DARAJA_CONSUMER_KEY,
  consumerSecret: process.env.DARAJA_CONSUMER_SECRET,
  environment: "sandbox", // or "production", or baseUrl for the mock
  shortCode: "174379",
  passkey: process.env.DARAJA_PASSKEY,
});
```

## Methods

| Method | Operation |
| --- | --- |
| `accessToken()` | [Access token](../../reference/access-token/) (cached) |
| `stkPush()` | [STK Push](../../reference/stk-push/) |
| `stkQuery()`, `waitForStkResult()` | [STK Push Query](../../reference/stk-push-query/) |
| `c2bRegisterUrls()`, `c2bSimulate()` | [C2B](../../reference/c2b-register-url/) |
| `b2cPayment()` | [B2C](../../reference/b2c-payment/) |
| `b2bPayment()` | [B2B](../../reference/b2b-payment/) |
| `reversal()` | [Reversal](../../reference/reversal/) |
| `transactionStatus()` | [Transaction status](../../reference/transaction-status/) |
| `accountBalance()` | [Account balance](../../reference/account-balance/) |
| `dynamicQr()` | [Dynamic QR](../../reference/dynamic-qr/) |

## Reading callbacks

| Function | Reads |
| --- | --- |
| `parseStkCallback(body)` | STK Push callbacks |
| `parseC2bTransaction(body)` | C2B validation and confirmation |
| `parseAsyncResult(body)` | Results of B2C, B2B, reversal, status and balance |
| `parseAccountBalance(value)` | The `AccountBalance` result parameter |

Each returns `null` for a body it doesn't recognise.

## Errors

`DarajaError` has `status`, `errorCode`, `isPending`, `isRateLimited`, `retryAfterMs` and `isProductMissing`. `DarajaValidationError` names the field that was refused. See [errors and rate limits](../../guide/errors/).

## Testing

```ts
const daraja = new Daraja({
  consumerKey: "mock-consumer-key",
  consumerSecret: "mock-consumer-secret",
  baseUrl: "http://127.0.0.1:4010",
  shortCode: "174379",
  passkey: "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919",
});
```

See [testing with the mock](../../guide/testing/).
