# @bytegigs/daraja

Typed Daraja (M-PESA) client for Node.js 20+, generated from an OpenAPI spec that is checked against Safaricom's sandbox every night. No runtime dependencies.

**Docs:** https://bytegigs-labs.github.io/daraja-openapi/sdks/typescript/

```bash
npm install @bytegigs/daraja
```

## Take a payment

```ts
import { Daraja } from "@bytegigs/daraja";

const daraja = new Daraja({
  consumerKey: process.env.DARAJA_CONSUMER_KEY,
  consumerSecret: process.env.DARAJA_CONSUMER_SECRET,
  environment: "sandbox",
  shortCode: "174379",
  passkey: process.env.DARAJA_PASSKEY,
});

const push = await daraja.stkPush({
  amount: 150,
  phone: "0712 345 678",
  callbackUrl: "https://your-app.example/daraja/callback",
  accountReference: "INV-1001",
  description: "Invoice 1001",
});
```

The client fetches and caches the access token, builds the STK password and timestamp in Kenyan time, and normalises the phone number. STK Push is never retried for you: a retry could prompt the customer twice.

## Confirm it

Daraja's callbacks are **not signed**, so confirm with Daraja before you deliver anything:

```ts
import { parseStkCallback } from "@bytegigs/daraja";

app.post("/daraja/callback", async (req, res) => {
  res.sendStatus(200); // answer Daraja first
  const result = parseStkCallback(req.body);
  if (!result) return; // not an STK Push result: ignore it
  try {
    const confirmed = await daraja.stkQuery({ checkoutRequestId: result.checkoutRequestId });
    if (confirmed.state === "paid") await markOrderPaid(result.checkoutRequestId, result.receipt);
  } catch (error) {
    // A 429 or "still processing": leave the order open and check again later.
    console.warn("payment not confirmed yet:", error.message);
  }
});
```

Some callbacks never arrive. `waitForStkResult` polls STK Push Query politely (it waits before the first query and backs off on 429), which also recovers those payments:

```ts
const result = await daraja.waitForStkResult({ checkoutRequestId: push.CheckoutRequestID });
if (result.state === "failed") console.log(result.meaning); // "The customer cancelled the payment"
```

## Test without the sandbox

[`@bytegigs/daraja-mock`](https://www.npmjs.com/package/@bytegigs/daraja-mock) answers like Daraja and sends real callbacks; the phone number picks the outcome. Point the client at it with `baseUrl`:

```ts
const daraja = new Daraja({ consumerKey: "mock-consumer-key", consumerSecret: "mock-consumer-secret", baseUrl: "http://127.0.0.1:4010", shortCode: "174379", passkey: process.env.DARAJA_PASSKEY });
```

In GitHub Actions, use the [Daraja Mock Server](https://github.com/marketplace/actions/daraja-mock-server) action.

## Also in the box

B2C, B2B, reversal, transaction status, account balance, C2B and Dynamic QR, plus `parseAsyncResult`, `parseC2bTransaction`, `securityCredential` and `DarajaError` with `isRateLimited`, `retryAfterMs` and `isPending`. See the [reference](https://bytegigs-labs.github.io/daraja-openapi/reference/access-token/).

Apache 2.0. Not made or endorsed by Safaricom.
