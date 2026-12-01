#!/usr/bin/env node
import { parseArgs } from "node:util";
import { createMock } from "./server.js";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: process.env.DARAJA_MOCK_PORT ?? "4010" },
    host: { type: "string", default: process.env.DARAJA_MOCK_HOST ?? "127.0.0.1" },
    delay: { type: "string", default: process.env.DARAJA_MOCK_DELAY_MS ?? "1500" },
    "allow-http": { type: "string", default: process.env.DARAJA_MOCK_ALLOW_HTTP ?? "localhost" },
    "query-min-interval": { type: "string", default: process.env.DARAJA_MOCK_QUERY_MIN_INTERVAL_MS ?? "0" },
    "c2b-validation": { type: "boolean", default: process.env.DARAJA_MOCK_C2B_VALIDATION === "true" },
    quiet: { type: "boolean", default: false },
  },
});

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
