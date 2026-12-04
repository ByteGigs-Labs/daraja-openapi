#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createMock } from "./server.js";

const USAGE = `Usage: npx @bytegigs/daraja-mock [options]

A local Daraja (M-PESA) API that sends real STK Push callbacks.

Options (each can also be set with the environment variable shown):
  --port <n>                 Port to listen on (DARAJA_MOCK_PORT, default 4010)
  --host <address>           Address to bind (DARAJA_MOCK_HOST, default 127.0.0.1)
  --delay <ms>               How long the customer takes to answer (DARAJA_MOCK_DELAY_MS, default 1500)
  --allow-http <mode>        http:// callback URLs: never, localhost or always (DARAJA_MOCK_ALLOW_HTTP, default localhost)
  --query-min-interval <ms>  Answer STK Push Query with 429 if sent sooner than this (default 0: off)
  --c2b-validation           Call your C2B validation URL before confirming
  --quiet                    Don't log requests
  --help                     Show this help

Credentials: DARAJA_MOCK_CONSUMER_KEY and DARAJA_MOCK_CONSUMER_SECRET
(default mock-consumer-key / mock-consumer-secret). Never use real ones.

Test phone numbers:
  254700000001  the customer cancels (1032)
  254700000002  balance too low (1)
  254700000003  the phone can't be reached (1037)
  254700000004  wrong PIN (2001)
  254700000005  paid, but the callback never arrives
  254700000006  paid, but STK Push Query says 4999 ("still processing") first
  anything else paid
`;

const parsed = (() => {
  try {
    return parseArgs({
      options: {
        port: { type: "string", default: process.env.DARAJA_MOCK_PORT ?? "4010" },
        host: { type: "string", default: process.env.DARAJA_MOCK_HOST ?? "127.0.0.1" },
        delay: { type: "string", default: process.env.DARAJA_MOCK_DELAY_MS ?? "1500" },
        "allow-http": { type: "string", default: process.env.DARAJA_MOCK_ALLOW_HTTP ?? "localhost" },
        "query-min-interval": { type: "string", default: process.env.DARAJA_MOCK_QUERY_MIN_INTERVAL_MS ?? "0" },
        "c2b-validation": { type: "boolean", default: process.env.DARAJA_MOCK_C2B_VALIDATION === "true" },
        quiet: { type: "boolean", default: false },
        help: { type: "boolean", short: "h", default: false },
      },
    });
  } catch (error) {
    console.error(`${(error as Error).message}\n\n${USAGE}`);
    process.exit(2);
  }
})();
const { values } = parsed;
if (values.help) {
  console.log(USAGE);
  process.exit(0);
}

const mode = values["allow-http"];
if (mode !== "never" && mode !== "localhost" && mode !== "always") {
  console.error('--allow-http must be "never", "localhost" or "always"');
  process.exit(2);
}

const mock = createMock({
  consumerKey: process.env.DARAJA_MOCK_CONSUMER_KEY,
  consumerSecret: process.env.DARAJA_MOCK_CONSUMER_SECRET,
  passkey: process.env.DARAJA_MOCK_PASSKEY,
  callbackDelayMs: Number(values.delay),
  allowHttpCallbacks: mode,
  queryMinIntervalMs: Number(values["query-min-interval"]),
  c2bValidation: values["c2b-validation"],
  securityCredential: process.env.DARAJA_MOCK_SECURITY_CREDENTIAL,
  log: values.quiet ? undefined : (line) => console.log(`[daraja-mock] ${line}`),
});

const url = await mock.listen(Number(values.port), values.host);
console.log(`[daraja-mock] listening on ${url}`);

const stop = async () => {
  await mock.close();
  process.exit(0);
};
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
