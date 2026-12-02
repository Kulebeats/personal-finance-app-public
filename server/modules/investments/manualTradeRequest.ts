import { createHash } from "node:crypto";
import type { InvestmentTransaction } from "@shared/schema";
import { ValidationError } from "../../core/errors";
import { Money } from "../../core/money";
import { createInvestmentTransactionSchema, type CreateInvestmentTransactionInput } from "./investments.validation";

export type ManualTradeRequestTermsV1 = Readonly<{
  version: 1;
  kind: "manual_investment_trade";
  accountId: string;
  holdingId: string;
  securityId: string;
  type: "buy" | "sell";
  transactionDate: string;
  quantity: string;
  price: string;
  amount: string;
  fees: string | null;
  currency: string | null;
  amountZmw: string | null;
  fxRate: string | null;
}>;

const fixed = (value: string, places: number) => new Money(value).amount.toFixed(places);
const optionalFixed = (value: string | undefined, places: number) => value === undefined ? null : fixed(value, places);

/**
 * Bind the submitted manual trade independently of current holdings, rates or
 * authorization. The receipt caller must separately scope the key and check
 * current authority. Run the existing bounds before formatting to storage scales.
 */
export function bindManualTradeRequest(input: CreateInvestmentTransactionInput) {
  const data = createInvestmentTransactionSchema.parse(input);
  if ((data.type !== "buy" && data.type !== "sell") || !data.holdingId || !data.securityId || !data.quantity || !data.price) {
    throw new ValidationError("Manual trade terms require a buy or sell");
  }
  if (data.transactionDate.startsWith("0000-")) {
    throw new ValidationError("Manual trade date must have a year of 0001 or later");
  }
  const terms: ManualTradeRequestTermsV1 = Object.freeze({
    version: 1,
    kind: "manual_investment_trade",
    accountId: data.accountId.toLowerCase(),
    holdingId: data.holdingId.toLowerCase(),
    securityId: data.securityId.toLowerCase(),
    type: data.type,
    transactionDate: data.transactionDate,
    quantity: fixed(data.quantity, 8),
    price: fixed(data.price, 4),
    amount: fixed(data.amount, 2),
    // Omission can change validation or audit meaning, even when a current
    // account or rate would happen to supply the same value.
    fees: optionalFixed(data.fees, 2),
    currency: data.currency ?? null,
    amountZmw: optionalFixed(data.amountZmw, 2),
    fxRate: optionalFixed(data.fxRate, 8),
  });
  const digest = createHash("sha256").update(JSON.stringify(terms), "utf8").digest("hex");
  return { terms, digest };
}

/** The v1 result binds the trade row returned by the writer, before any later reads. */
export function manualTradeResultDigest(transaction: InvestmentTransaction): string {
  const row = {
    id: transaction.id,
    householdId: transaction.householdId,
    accountId: transaction.accountId,
    holdingId: transaction.holdingId,
    securityId: transaction.securityId,
    type: transaction.type,
    quantity: transaction.quantity,
    price: transaction.price,
    amount: transaction.amount,
    currency: transaction.currency,
    fxRate: transaction.fxRate,
    amountZmw: transaction.amountZmw,
    fees: transaction.fees,
    withholdingTax: transaction.withholdingTax,
    linkedTransactionId: transaction.linkedTransactionId,
    transactionDate: transaction.transactionDate,
    notes: transaction.notes,
    createdAt: transaction.createdAt?.toISOString() ?? null,
  } satisfies Omit<InvestmentTransaction, "createdAt"> & { createdAt: string | null };
  return createHash("sha256").update(JSON.stringify({ version: 1, kind: "manual_investment_trade_result", row }), "utf8").digest("hex");
}
