import { describe, expect, it } from "vitest";
import {
  DarajaValidationError,
  darajaTimestamp,
  describeStkResult,
  normalizePhone,
  parseDarajaTimestamp,
  parseStkCallback,
  stkPassword,
} from "../src/index.js";
import { spec } from "../../../test/spec.js";

describe("normalizePhone", () => {
  it.each([
    ["0712345678", "254712345678"],
    ["0712 345 678", "254712345678"],
    ["+254 712-345-678", "254712345678"],
    ["254712345678", "254712345678"],
    ["712345678", "254712345678"],
    ["0112345678", "254112345678"],
  ])("reads %s", (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });

  it.each(["0812345678", "25471234567", "+1 415 555 0100", "", "07123456789"])("rejects %s", (input) => {
    expect(() => normalizePhone(input)).toThrow(DarajaValidationError);
  });
});

describe("timestamps", () => {
  it("formats in Kenyan time whatever the server's zone", () => {
    expect(darajaTimestamp(new Date("2026-11-30T21:30:05Z"))).toBe("20261201003005");
  });

  it("reads a Daraja timestamp back to the same instant", () => {
    const date = new Date("2026-11-30T07:10:12Z");
    expect(parseDarajaTimestamp(darajaTimestamp(date))?.toISOString()).toBe(date.toISOString());
    expect(parseDarajaTimestamp(20261130101012)?.toISOString()).toBe("2026-11-30T07:10:12.000Z");
    expect(parseDarajaTimestamp("not a date")).toBeNull();
  });
});

describe("stkPassword", () => {
  it("matches the example in the spec", () => {
    const example = spec.paths["/mpesa/stkpush/v1/processrequest"].post.requestBody.content["application/json"].example;
    expect(
      stkPassword(example.BusinessShortCode, "bfb279f9aa9bdbcf158e97dd71a467cd2e0c893059b10f78e6b72ada1ed2c919", example.Timestamp),
    ).toBe(example.Password);
  });
});

describe("parseStkCallback", () => {
  const examples =
    spec.paths["/mpesa/stkpush/v1/processrequest"].post.callbacks.stkResult["{$request.body#/CallBackURL}"].post.requestBody
      .content["application/json"].examples;

  it("flattens a paid callback", () => {
    const result = parseStkCallback(examples.paid.value);
    expect(result).toMatchObject({
      paid: true,
      resultCode: 0,
      amount: 1,
      receipt: "TKU3XXXXXX",
      phone: "254708374149",
      meaning: "Paid",
    });
    expect(result.transactionDate?.toISOString()).toBe("2026-11-30T07:10:12.000Z");
  });

  it("explains a cancelled one and carries no payment details", () => {
    const result = parseStkCallback(examples.cancelled.value);
    expect(result).toMatchObject({ paid: false, resultCode: 1032, amount: null, receipt: null });
    expect(result.meaning).toBe("The customer cancelled the payment");
  });

  it("returns null for bodies that aren't STK Push results, without throwing", () => {
    expect(parseStkCallback({})).toBeNull();
    expect(parseStkCallback(null)).toBeNull();
    expect(parseStkCallback("not json")).toBeNull();
    expect(parseStkCallback({ Body: { stkCallback: { ResultCode: 0 } } })).toBeNull();
    expect(parseStkCallback({ Body: { stkCallback: { ResultCode: "x", CheckoutRequestID: "a" } } })).toBeNull();
  });

  it("never reports money on a failed result, even if metadata is present", () => {
    const result = parseStkCallback({
      Body: {
        stkCallback: {
          MerchantRequestID: "m",
          CheckoutRequestID: "c",
          ResultCode: 1,
          ResultDesc: "insufficient",
          CallbackMetadata: { Item: [{ Name: "Amount", Value: 500 }] },
        },
      },
    });
    expect(result.paid).toBe(false);
    expect(result.amount).toBeNull();
  });

  it("describes unknown codes honestly", () => {
    expect(describeStkResult(4242)).toBe("Not paid (Daraja result code 4242)");
  });
});
