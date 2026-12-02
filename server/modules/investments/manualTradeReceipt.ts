import { and, eq } from "drizzle-orm";
import { MANUAL_TRADE_PREWRITE_REFUSAL } from "@shared/manual-investment-trade";
import { investmentManualTradeReceipts, investmentTransactions } from "@shared/schema";
import { visibleInvestmentTransactionPredicate } from "../../core/authz/investment-visibility";
import type { ZodIssue } from "zod";
import { ConflictError, NotFoundError, ValidationError } from "../../core/errors";
import type { HouseholdContext } from "../../middleware/householdGuard";
import type { TransactionType } from "../../utils/withTransaction";
import { lockInvestmentTransactionSources } from "./investmentTransactionAccess";
import { manualTradeResultDigest } from "./manualTradeRequest";

const unavailable = () => new ConflictError("The original manual trade receipt is unavailable");

function manualTradePrewriteDetails(idempotencyKey: string) {
  return { outcome: MANUAL_TRADE_PREWRITE_REFUSAL, idempotencyKey };
}

/** Issued only when the route rejects the identified request before admission. */
export class ManualTradeValidationError extends ValidationError {
  constructor(private readonly idempotencyKey: string, issues: ZodIssue[]) {
    super("Invalid request data", issues);
  }

  override toJSON() {
    const response = super.toJSON();
    return { ...response, error: { ...response.error, details: manualTradePrewriteDetails(this.idempotencyKey) } };
  }
}

/** Issued only on the locked fresh-sale quantity check, before insertion. */
export class ManualTradeInsufficientSharesError extends ConflictError {
  constructor(private readonly idempotencyKey: string) {
    super("Insufficient shares to sell");
  }

  override toJSON() {
    const response = super.toJSON();
    return { ...response, error: { ...response.error, details: manualTradePrewriteDetails(this.idempotencyKey) } };
  }
}

/** The caller holds the current writer identity and credential locks. */
export async function replayManualTradeReceipt(
  tx: TransactionType, actor: HouseholdContext, idempotencyKey: string, requestDigest: string,
) {
  const [receipt] = await tx.select().from(investmentManualTradeReceipts).where(and(
    eq(investmentManualTradeReceipts.householdId, actor.householdId),
    eq(investmentManualTradeReceipts.actorUserId, actor.userId),
    eq(investmentManualTradeReceipts.idempotencyKey, idempotencyKey),
  ));
  if (!receipt) return null;

  const original = and(eq(investmentTransactions.id, receipt.tradeId), eq(investmentTransactions.householdId, actor.householdId));
  // This read only identifies the custody to lock. The result is read again
  // after those locks, in the same order as the ordinary trade writer.
  const [source] = await tx.select({ accountId: investmentTransactions.accountId,
    holdingId: investmentTransactions.holdingId, securityId: investmentTransactions.securityId,
  }).from(investmentTransactions).where(original);
  if (!source?.holdingId || !source.securityId) throw unavailable();
  const current = await lockInvestmentTransactionSources(tx, actor, source).catch(error => {
    if (error instanceof NotFoundError) throw unavailable();
    throw error;
  });

  const [transaction] = await tx.select().from(investmentTransactions).where(and(
    original,
    eq(investmentTransactions.accountId, source.accountId),
    eq(investmentTransactions.holdingId, source.holdingId),
    eq(investmentTransactions.securityId, source.securityId),
    visibleInvestmentTransactionPredicate(current.actor),
  )).for("share");
  if (!transaction || (transaction.type !== "buy" && transaction.type !== "sell") ||
      transaction.linkedTransactionId !== null || receipt.requestVersion !== 1 ||
      manualTradeResultDigest(transaction) !== receipt.resultDigest) throw unavailable();
  if (receipt.requestDigest !== requestDigest) {
    throw new ConflictError("The trade does not match its original submission");
  }
  return transaction;
}
