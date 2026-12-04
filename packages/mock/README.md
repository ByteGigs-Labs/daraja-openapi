# @bytegigs/daraja-mock

A local Daraja (M-PESA) API for tests and CI. It answers like Daraja, checks your STK password, and sends real STK Push callbacks to your app. The phone number picks the outcome.

```bash
npx @bytegigs/daraja-mock --port 4010
npx @bytegigs/daraja-mock --help
```

It listens on `127.0.0.1` only. Its `/__mock/*` endpoints list and reset every test transaction without credentials, so don't expose it on a network: keep `--host` at its default except inside an isolated container or CI job.

Point any Daraja client at `http://127.0.0.1:4010` with consumer key `mock-consumer-key` and secret `mock-consumer-secret`.

| Phone number | What happens |
| --- | --- |
| `254700000001` | The customer cancels (1032) |
| `254700000002` | Balance too low (1); B2C fails for insufficient funds |
| `254700000003` | The phone can't be reached (1037) |
| `254700000004` | Wrong PIN (2001) |
| `254700000005` | Paid, but the callback never arrives; B2C times out in the queue |
| `254700000006` | Paid, but until then STK Push Query answers `ResultCode` 4999 ("still under processing"), as the real sandbox can |
| Any other valid number | Paid |

In your own tests you can also start it from code:

```ts
import { createMock } from "@bytegigs/daraja-mock";

const mock = createMock({ callbackDelayMs: 300 });
const url = await mock.listen(0);
// ... run your tests against url, then:
await mock.close();
```

In GitHub Actions, use the [Daraja Mock Server](https://github.com/marketplace/actions/daraja-mock-server) action: no ngrok, no sandbox keys.

**Docs:** https://bytegigs-labs.github.io/daraja-openapi/guide/testing/

Apache 2.0. Not made or endorsed by Safaricom.
