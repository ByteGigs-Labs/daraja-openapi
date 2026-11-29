/** Plain-language meanings for the STK Push result codes Daraja commonly returns. */
export const STK_RESULT_MEANINGS: Readonly<Record<number, string>> = {
  0: "Paid",
  1: "The customer's M-PESA balance was too low",
  1001: "The customer already has a payment in progress",
  1019: "The payment prompt expired",
  1025: "Daraja could not send the prompt",
  1032: "The customer cancelled the payment",
  1037: "The customer's phone could not be reached, or they did not respond",
  2001: "The customer entered the wrong PIN",
  9999: "Daraja could not send the prompt",
};

export function describeStkResult(code: number): string {
  return STK_RESULT_MEANINGS[code] ?? `Not paid (Daraja result code ${code})`;
}
