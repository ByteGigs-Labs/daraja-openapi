import { describe, expect, it } from "vitest";
import { Daraja, DarajaError, DarajaValidationError, parseAsyncResult, parseDarajaTimestamp } from "../src/index.js";

const creds = { consumerKey: "k", consumerSecret: "s" };

describe("base URL", () => {
  it("refuses plain http to anything but this machine", () => {
    expect(() => new Daraja({ ...creds, baseUrl: "http://evil.example" })).toThrow(DarajaValidationError);
    expect(() => new Daraja({ ...creds, baseUrl: "ftp://sandbox.safaricom.co.ke" })).toThrow(/https/);
    expect(new Daraja({ ...creds, baseUrl: "http://127.0.0.1:4010/" }).baseUrl).toBe("http://127.0.0.1:4010");
    expect(new Daraja({ ...creds, baseUrl: "http://localhost:4010" }).baseUrl).toBe("http://localhost:4010");
  });

  it("refuses credentials, queries and fragments", () => {
    expect(() => new Daraja({ ...creds, baseUrl: "https://user:pw@sandbox.safaricom.co.ke" })).toThrow(DarajaValidationError);
    expect(() => new Daraja({ ...creds, baseUrl: "https://sandbox.safaricom.co.ke/?x=1" })).toThrow(DarajaValidationError);
  });

  it("rejects an unknown environment instead of sending requests to 'undefined'", () => {
    expect(() => new Daraja({ ...creds, environment: "prod" as never })).toThrow(/sandbox/);
  });

  it("trims trailing slashes in linear time (CodeQL js/polynomial-redos)", () => {
    const started = performance.now();
    const daraja = new Daraja({ ...creds, baseUrl: `https://sandbox.safaricom.co.ke${"/".repeat(100_000)}a` });
    expect(performance.now() - started).toBeLessThan(200);
    expect(daraja.baseUrl.endsWith("a")).toBe(true);
    expect(new Daraja({ ...creds, baseUrl: "https://sandbox.safaricom.co.ke///" }).baseUrl).toBe("https://sandbox.safaricom.co.ke");
  });

  it("never follows redirects, so credentials can't be forwarded", async () => {
    let seen: RequestInit | undefined;
    const daraja = new Daraja({
      ...creds,
      fetch: (async (_url: string, init: RequestInit) => {
        seen = init;
        return new Response(JSON.stringify({ access_token: "t", expires_in: "3599" }), { status: 200 });
      }) as typeof fetch,
    });
    await daraja.accessToken();
    expect(seen?.redirect).toBe("error");
  });
});

describe("unsigned callback input", () => {
  it("can't pollute prototypes through ResultParameters", () => {
    const result = parseAsyncResult({
      Result: {
        ResultType: 0, ResultCode: 0, ResultDesc: "", OriginatorConversationID: "o", ConversationID: "c",
        ResultParameters: { ResultParameter: [{ Key: "__proto__", Value: "x" }, { Key: "constructor", Value: 1 }] },
      },
    });
    expect(Object.getPrototypeOf(result?.params)).toBeNull();
    expect(({} as Record<string, unknown>).constructor).toBe(Object);
    expect(result?.params.constructor).toBe(1);
  });

  it("rejects impossible timestamps instead of rolling them over", () => {
    expect(parseDarajaTimestamp("20261332101000")).toBeNull();
    expect(parseDarajaTimestamp("20260230101000")).toBeNull();
    expect(parseDarajaTimestamp("20261130101000")?.toISOString()).toBe("2026-11-30T07:10:00.000Z");
  });
});

describe("secrets", () => {
  it("never appear when the client is logged", async () => {
    const { inspect } = await import("node:util");
    const daraja = new Daraja({ ...creds, consumerSecret: "TOP-SECRET", passkey: "PASSKEY", initiatorPassword: "INIT-PW" });
    for (const text of [inspect(daraja, { depth: 5, showHidden: true }), JSON.stringify(daraja), String(daraja)]) {
      expect(text).not.toMatch(/TOP-SECRET|PASSKEY|INIT-PW/);
    }
  });
});

describe("errors", () => {
  it("know when the app lacks an API product", () => {
    expect(new DarajaError("Invalid API call as no apiproduct match found", 401, null, null).isProductMissing).toBe(true);
  });
});
