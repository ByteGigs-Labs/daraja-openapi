# daraja-openapi

**A verified OpenAPI spec for Safaricom's Daraja (M-PESA) API, a typed TypeScript client generated from it, and a mock that sends real callbacks, for local tests and CI.**

Safaricom doesn't publish a machine-readable description of Daraja, so every M-PESA library re-reads the docs and guesses. This project writes the API down once, as an OpenAPI 3.1 spec, checks it against the Daraja sandbox every night, and generates clients from it. When Daraja changes, the spec changes, and every client follows.

| Package | What it is |
|---|---|
| [`spec/daraja.openapi.yaml`](spec/daraja.openapi.yaml) | The spec: OAuth, M-PESA Express (STK Push), STK Push Query and the callback body |
| [`@bytegigs/daraja`](packages/typescript) | TypeScript client for Node.js 20+, no runtime dependencies |
| [`@bytegigs/daraja-mock`](packages/mock) | A local Daraja that sends STK callbacks, with test numbers for every outcome |
| [`actions/daraja-mock`](actions/daraja-mock) | The mock as a GitHub Action, for testing M-PESA code in CI with no sandbox keys |

> This project is independent and is not made or endorsed by Safaricom.

## Quick start

```bash
npm install @bytegigs/daraja
```

```ts
import { Daraja } from "@bytegigs/daraja";

const daraja = new Daraja({
  consumerKey: process.env.DARAJA_CONSUMER_KEY!,
  consumerSecret: process.env.DARAJA_CONSUMER_SECRET!,
  environment: "sandbox", // or "production"
  shortCode: process.env.DARAJA_SHORTCODE!,
  passkey: process.env.DARAJA_PASSKEY!,
});

const { CheckoutRequestID } = await daraja.stkPush({
  amount: 150,
  phone: "0712 345 678", // any Kenyan format works
  callbackUrl: "https://your-app.example/mpesa/callback",
  accountReference: "INV-1001", // up to 12 characters
  description: "Invoice 1001", // up to 13 characters
});
```

The client handles the parts that trip people up:
- It caches the access token and shares one refresh between concurrent requests.
- It builds the STK password and the timestamp in Kenyan time, whatever time zone your server runs in.
- It accepts phone numbers in any common Kenyan format.
- It checks field limits before sending, so Daraja never sees a bad request.

It never retries an STK Push by itself, because a retry would send the customer a second prompt.

## Handling the callback

Daraja POSTs the result to your `callbackUrl`. **These callbacks are not signed**, so treat one as a notification, and confirm the payment before you deliver anything.

```ts
import { parseStkCallback } from "@bytegigs/daraja";

app.post("/mpesa/callback", async (req, res) => {
  res.sendStatus(200); // answer Daraja quickly
  const result = parseStkCallback(req.body);
  // result.paid, result.amount, result.receipt, result.meaning ("The customer cancelled the payment")
  const confirmed = await daraja.stkQuery({ checkoutRequestId: result.checkoutRequestId });
  if (confirmed.state === "paid") await markOrderPaid(result.checkoutRequestId, result.receipt);
});
```

Callbacks can also go missing. `waitForStkResult` polls the STK Push Query until the customer answers, which also recovers payments whose callback never arrived:

```ts
const status = await daraja.waitForStkResult({ checkoutRequestId, timeoutMs: 90_000 });
```

Don't query straight after the push. The nightly sandbox run found that Daraja answers **HTTP 429** to an STK Push Query sent seconds after the STK Push. `waitForStkResult` waits before its first query and backs off on 429. If you call `stkQuery` yourself, check `error.isRateLimited` and `error.retryAfterMs`.

## Testing without the sandbox

The mock behaves like Daraja and then sends the STK callback to your app, which the real sandbox can't do in CI. The phone number picks the outcome:

| Phone number | Result |
|---|---|
| `254700000001` | Cancelled by the customer (`1032`) |
| `254700000002` | Insufficient balance (`1`) |
| `254700000003` | Phone unreachable or no response (`1037`) |
| `254700000004` | Wrong PIN (`2001`) |
| `254700000005` | Paid, but **the callback is never sent**, to test your reconciliation |
| any other valid number | Paid |

**Locally:**

```bash
npx @bytegigs/daraja-mock --port 4010
```

Then point the client at it with `baseUrl: "http://127.0.0.1:4010"`. The mock accepts `mock-consumer-key` / `mock-consumer-secret` and Daraja's public sandbox passkey.

**In GitHub Actions:**

```yaml
- id: daraja
  uses: ByteGigs-Labs/daraja-openapi/actions/daraja-mock@v0.1.0
- run: npm test
  env:
    DARAJA_BASE_URL: ${{ steps.daraja.outputs.url }}
```

## How the spec stays true

- **Every operation says whether it is verified.** `x-daraja-verified` holds the date its contract test last passed against the sandbox, or `null` until it has.
- **A nightly sandbox run** checks the spec against the real sandbox ([workflow](.github/workflows/sandbox-contract.yml)). If Daraja behaves differently, the workflow opens a `spec-drift` issue through the GitHub API.
- **The mock is tested against the spec's own schemas**, so it can't drift from the spec either.
- **CI fails if the spec changes without the generated types being regenerated.**

To change the spec:

1. Edit `spec/daraja.openapi.yaml`.
2. Run `npm run generate`.
3. Run `npm run lint:spec && npm test`.
4. Open a pull request.

## Development

```bash
npm install
npm run lint:spec   # Spectral
npm run generate    # regenerate TypeScript types from the spec
npm run typecheck
npm run build
npm test            # SDK and mock tests, including spec conformance
npm run test:contract   # against the real sandbox; needs DARAJA_* variables
```

## Roadmap

- **Spec:** C2B, B2C, B2B, reversal, transaction status, account balance and Dynamic QR.
- **Generated clients:** PHP, Python, Kotlin, and Swift (swift-openapi-generator with AsyncHTTPClient, Swift 6).

## Security

Keep consumer secrets and passkeys in environment variables or a secret manager, never in source code or in a mobile app. The client never includes credentials when it is logged or serialised. To report a vulnerability, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
