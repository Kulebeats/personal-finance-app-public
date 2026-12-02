import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { InvestmentTransaction } from "@shared/schema";
import { createInvestmentTransactionSchema } from "../investments.validation";
import { bindManualTradeRequest, manualTradeResultDigest } from "../manualTradeRequest";

const accountId = "a7be7863-8d53-482e-bdfd-c9f3ce61a710";
const holdingId = "61b1f991-6781-427a-8462-d30e71915806";
const securityId = "e86127d3-7f1c-4ebf-9751-94a5d9165996";
const request = { accountId, holdingId, securityId, type: "buy", quantity: "2", price: "10",
  amount: "21.00", fees: "1.00", currency: "USD", amountZmw: "422.59", fxRate: "20.12345678", transactionDate: "2026-03-12" };
const bind = (data: object = request) => bindManualTradeRequest(createInvestmentTransactionSchema.parse(data));

describe("manual investment trade v1 request binding", () => {
  it("accepts a normalized optional key only for buys and sells", () => {
    const idempotencyKey = "4f9b2994-0f5c-44f9-b3c5-86cfefdfd099";
    expect(createInvestmentTransactionSchema.parse({ ...request, idempotencyKey: idempotencyKey.toUpperCase() }).idempotencyKey)
      .toBe(idempotencyKey);
    expect(createInvestmentTransactionSchema.parse(request).idempotencyKey).toBeUndefined();
    expect(createInvestmentTransactionSchema.safeParse({ ...request, idempotencyKey: "invalid" }).success).toBe(false);
    const income = { accountId, holdingId, securityId, type: "dividend", currency: "USD",
      transactionDate: request.transactionDate, amount: "21.00" };
    expect(createInvestmentTransactionSchema.safeParse(income).success).toBe(true);
    expect(createInvestmentTransactionSchema.safeParse({ ...income, idempotencyKey }).success).toBe(false);
  });

  it("pins the canonical terms and digest for an admitted dated trade", () => {
    const expected = {
      version: 1, kind: "manual_investment_trade",
      accountId, holdingId, securityId, type: "buy", transactionDate: "2026-03-12",
      quantity: "2.00000000", price: "10.0000", amount: "21.00", fees: "1.00", currency: "USD",
      amountZmw: "422.59", fxRate: "20.12345678",
    };
    expect(bind()).toEqual({ terms: expected, digest: createHash("sha256").update(JSON.stringify(expected), "utf8").digest("hex") });
  });

  it("normalizes equivalent admitted UUID and decimal spellings without changing the calendar day", () => {
    expect(bind({
      ...request, accountId: accountId.toUpperCase(), holdingId: holdingId.toUpperCase(), securityId: securityId.toUpperCase(),
      quantity: "2e0", price: "10.00000", amount: 21, fees: 1, amountZmw: 422.59, fxRate: "20.123456780",
    })).toEqual(bind());
  });

  it.each(["currency", "amountZmw", "fxRate"] as const)("preserves an omitted %s claim", field => {
    const omitted = bind({ ...request, [field]: undefined });
    expect(omitted.terms[field]).toBeNull();
    expect(omitted.digest).not.toBe(bind().digest);
  });

  it("distinguishes omitted fees from an explicitly declared zero fee", () => {
    const terms = { ...request, amount: "20.00", amountZmw: undefined, fxRate: undefined };
    const omitted = bind({ ...terms, fees: undefined });
    const explicit = bind({ ...terms, fees: "0" });
    expect(omitted.terms.fees).toBeNull();
    expect(explicit.terms.fees).toBe("0.00");
    expect(omitted.digest).not.toBe(explicit.digest);
  });

  it.each([
    { accountId: "8d31fcad-9f1d-4d09-92a0-6954bffa6cb2" },
    { holdingId: "8d31fcad-9f1d-4d09-92a0-6954bffa6cb2" },
    { securityId: "8d31fcad-9f1d-4d09-92a0-6954bffa6cb2" },
    { type: "sell", amount: "19.00", amountZmw: "382.35" },
    { transactionDate: "2026-03-13" },
    { quantity: "1", price: "20.00" },
    { price: "11", amount: "23.00", amountZmw: "462.84" },
    { amount: "22.00", fees: "2.00", amountZmw: "442.72" },
    { fxRate: "20.10", amountZmw: "422.10" },
  ])("changes the digest for valid changed terms %j", changes => {
    expect(bind({ ...request, ...changes }).digest).not.toBe(bind().digest);
  });

  it.each([
    { quantity: "2.000000001" },
    { price: "10.00001" },
    { amount: "21.001" },
    { fees: "1.001" },
    { amountZmw: "422.591" },
    { fxRate: "20.123456781" },
    { transactionDate: "2026-02-30" },
    { transactionDate: "0000-03-12" },
    { withholdingTax: "0.00" },
  ])("refuses to round or bind non-admitted terms %j", changes => {
    const admitted = createInvestmentTransactionSchema.parse(request);
    expect(() => bindManualTradeRequest({ ...admitted, ...changes })).toThrow();
  });

  it("refuses another admitted investment transaction type", () => {
    const income = createInvestmentTransactionSchema.parse({ accountId, holdingId, securityId, type: "dividend",
      transactionDate: request.transactionDate, amount: "21.00", currency: "USD" });
    expect(() => bindManualTradeRequest(income)).toThrow("Manual trade terms require a buy or sell");
  });
});

const tradeRow: InvestmentTransaction = {
  id: "6c965e41-46b5-49be-b7fe-c008b74f04c1",
  householdId: "516983e7-66e5-49a8-8783-21f37e4cf194",
  accountId, holdingId, securityId, type: "sell",
  transactionDate: "2026-03-12",
  quantity: "2.00000000", price: "12.0000", amount: "23.00", currency: "USD",
  fxRate: "20.00000000", amountZmw: "460.00", fees: "1.00", withholdingTax: "0.00",
  linkedTransactionId: null, notes: null, createdAt: new Date("2026-03-12T12:34:56.789Z"),
};
const replacementId = "8d31fcad-9f1d-4d09-92a0-6954bffa6cb2";

describe("manual investment trade v1 result digest", () => {
  it("pins the result domain, stored values and field order independently", () => {
    const canonical = '{"version":1,"kind":"manual_investment_trade_result","row":{' +
      '"id":"6c965e41-46b5-49be-b7fe-c008b74f04c1","householdId":"516983e7-66e5-49a8-8783-21f37e4cf194",' +
      `"accountId":"${accountId}","holdingId":"${holdingId}","securityId":"${securityId}","type":"sell",` +
      '"quantity":"2.00000000","price":"12.0000","amount":"23.00","currency":"USD","fxRate":"20.00000000",' +
      '"amountZmw":"460.00","fees":"1.00","withholdingTax":"0.00","linkedTransactionId":null,' +
      '"transactionDate":"2026-03-12","notes":null,"createdAt":"2026-03-12T12:34:56.789Z"}}';
    expect(manualTradeResultDigest(tradeRow)).toBe(createHash("sha256").update(canonical, "utf8").digest("hex"));
  });

  it.each([tradeRow.createdAt, null])("repeats across a JSON roundtrip with timestamp %j", createdAt => {
    const original = { ...tradeRow, createdAt };
    const { createdAt: wireTimestamp, ...wire }: Omit<InvestmentTransaction, "createdAt"> & { createdAt: string | null } =
      JSON.parse(JSON.stringify(original));
    const fromWire = { createdAt: wireTimestamp === null ? null : new Date(wireTimestamp), ...wire };
    expect(manualTradeResultDigest(fromWire)).toBe(manualTradeResultDigest(original));
  });

  it.each([
    { id: replacementId }, { householdId: replacementId }, { accountId: replacementId },
    { holdingId: null }, { securityId: null }, { type: "buy" },
    { quantity: "2.00000001" }, { price: "12.0001" }, { amount: "23.0" },
    { currency: "EUR" }, { fxRate: null }, { amountZmw: null },
    { fees: null }, { withholdingTax: null }, { linkedTransactionId: replacementId },
    { transactionDate: "2026-03-13" }, { notes: "" },
    { createdAt: new Date("2026-03-12T12:34:56.790Z") }, { createdAt: null },
  ] satisfies Partial<InvestmentTransaction>[])("binds a change to any exact persisted field %j", change => {
    expect(manualTradeResultDigest({ ...tradeRow, ...change })).not.toBe(manualTradeResultDigest(tradeRow));
  });
});
