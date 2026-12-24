/**
 * FIN-06 / R10.1: links a refund to the expense it pays back.
 *
 * Budgets subtract a linked refund from the original's category and month, at
 * the original's rate. Every rule is checked with both rows locked, and a row
 * the member cannot see is answered exactly like one that does not exist.
 */
import { and, eq, inArray, isNull } from "drizzle-orm";
import { accounts, transactions, type Transaction } from "@shared/schema";
import { visibleTransactionPredicate } from "../../core/authz/transaction-visibility";
import {
  NotFoundError, RefundExceedsOriginalError, RefundLinkedError, RefundPrivacyMismatchError, ValidationError,
} from "../../core/errors";
import { Money } from "../../core/money";
import { db } from "../../db";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { lockTransactionCreateGrant } from "../../repositories/TransactionCreateBoundary";
import {
  deleteRefundLink, HOUSEHOLD_AUDIENCE, insertRefundLink, isSecurityIncome, readLinkedPeers, readVisiblePeers,
  refundAudience, refundsExceed, releaseRefundLink, sharesAudience,
} from "../../repositories/TransactionRefundLinkRepository";
import { invalidateOnChangeAfterCommit } from "../../services/CacheInvalidation";
import { withTransaction, type TransactionType } from "../../utils/withTransaction";

type LockedRow = Transaction & { audience: string | null };
export type VisiblePeer = Awaited<ReturnType<typeof readVisiblePeers>>[number];
export interface RefundLinks {
  original: VisiblePeer | null;
  refunds: VisiblePeer[];
}

const notFound = () => new NotFoundError("Transaction not found");

function refuse(field: string, message: string): never {
  throw new ValidationError(message, [{ field, message }]);
}

/**
 * Locks in the ledger's order (grant, transactions by id, accounts by id), then
 * rechecks what the member may see. Rows they cannot see are left out.
 */
async function lockVisibleRows(tx: TransactionType, actor: HouseholdContext, ids: string[]): Promise<Map<string, LockedRow>> {
  const grant = await lockTransactionCreateGrant(tx, actor.householdId, { createActor: actor });
  if (!grant) throw notFound();
  const rows = await tx.select().from(transactions).where(and(
    inArray(transactions.id, ids), eq(transactions.householdId, actor.householdId), isNull(transactions.deletedAt),
  )).orderBy(transactions.id).for("update");
  if (rows.length === 0) return new Map();
  const held = await tx.select().from(accounts).where(and(
    inArray(accounts.id, rows.map(row => row.accountId)), eq(accounts.householdId, actor.householdId),
  )).orderBy(accounts.id).for("share");
  const visible = await tx.select({ id: transactions.id }).from(transactions)
    .where(and(inArray(transactions.id, ids), visibleTransactionPredicate(grant)));
  const visibleIds = new Set(visible.map(row => row.id));
  return new Map(rows.filter(row => visibleIds.has(row.id))
    .map(row => [row.id, { ...row, audience: refundAudience(row, held.find(account => account.id === row.accountId)) }]));
}

const isPosted = (row: Transaction) => !row.isPending && row.status !== "pending";

async function assertLinkable(tx: TransactionType, refund: LockedRow, original: LockedRow): Promise<void> {
  if (refund.type !== "income") refuse("id", "Only an income transaction can be a refund");
  if (original.type !== "expense") refuse("originalTransactionId", "A refund can only be linked to an expense");
  if (!isPosted(refund) || !isPosted(original)) refuse("originalTransactionId", "Both transactions must be posted");
  if (!refund.currency || refund.currency !== original.currency) {
    refuse("originalTransactionId", "The refund and the expense must be in the same currency");
  }
  if (![refund, original].every(row => new Money(row.amount, row.currency ?? undefined).isPositive())) {
    refuse("originalTransactionId", "Both transactions must have a positive amount");
  }
  if (await isSecurityIncome(tx, refund.id)) refuse("id", "Interest from a government security cannot be a refund");
  if (!sharesAudience(refund.audience, original.audience)) throw new RefundPrivacyMismatchError();
}

/** The household sees an audit row only when it can see both sides. */
const auditHousehold = (actor: HouseholdContext, ...rows: LockedRow[]) =>
  rows.every(row => row.audience === HOUSEHOLD_AUDIENCE) ? actor.householdId : null;

/** Both ends are read at one moment: a privacy change between two reads could show a pair nobody may see together. */
export async function getRefundLinks(actor: HouseholdContext, id: string): Promise<RefundLinks> {
  return db.transaction(async (tx) => {
    const [row] = await tx.select({ id: transactions.id }).from(transactions)
      .where(and(eq(transactions.id, id), visibleTransactionPredicate(actor))).limit(1);
    if (!row) throw notFound();
    const [original] = await readVisiblePeers(tx, actor, "refund", id);
    return { original: original ?? null, refunds: await readVisiblePeers(tx, actor, "original", id) };
  }, { isolationLevel: "repeatable read", accessMode: "read only" });
}

export async function linkRefund(actor: HouseholdContext, refundId: string, originalId: string, ipAddress?: string): Promise<RefundLinks> {
  if (refundId === originalId) refuse("originalTransactionId", "A transaction cannot refund itself");
  await withTransaction(async (tx) => {
    const rows = await lockVisibleRows(tx, actor, [refundId, originalId]);
    const refund = rows.get(refundId), original = rows.get(originalId);
    if (!refund || !original) throw notFound();
    const [existing] = await readLinkedPeers(tx, "refund", refundId, actor);
    if (existing?.originalId === originalId) return;

    await assertLinkable(tx, refund, original);
    if (existing?.isVisible) throw new RefundLinkedError();
    const linked = (await readLinkedPeers(tx, "original", originalId, actor)).filter(peer => peer.isLive);
    if (refundsExceed([...linked.filter(peer => peer.isVisible), refund], original)) throw new RefundExceedsOriginalError();

    const origin = { userId: actor.userId, ipAddress };
    // Refunds this member cannot see must not explain a refusal, so they give way.
    if (refundsExceed([...linked, refund], original)) {
      for (const peer of linked.filter(candidate => !candidate.isVisible)) {
        await releaseRefundLink(tx, { id: peer.refundId, amount: peer.amount, currency: peer.currency }, originalId, origin);
      }
    }
    if (existing) await releaseRefundLink(tx, refund, existing.originalId, origin);
    await insertRefundLink(tx, actor.householdId, refund, originalId,
      { ...origin, householdId: auditHousehold(actor, refund, original) });
  });
  await invalidateOnChangeAfterCommit("transaction", actor.householdId);
  return getRefundLinks(actor, refundId);
}

/**
 * Removes the link to the original the caller was shown, and no other: a newer
 * link stays. Every other case answers alike, with the links the caller can see
 * now, so an original they cannot see reads like one that does not exist.
 */
export async function unlinkRefund(
  actor: HouseholdContext, refundId: string, originalId: string, ipAddress?: string,
): Promise<RefundLinks> {
  await withTransaction(async (tx) => {
    const rows = await lockVisibleRows(tx, actor, [refundId, originalId]);
    const refund = rows.get(refundId), original = rows.get(originalId);
    if (!refund) throw notFound();
    const [link] = await readLinkedPeers(tx, "refund", refundId, actor);
    if (!original || link?.originalId !== originalId) return;
    await deleteRefundLink(tx, refund, original.id,
      { userId: actor.userId, ipAddress, householdId: auditHousehold(actor, refund, original) });
  });
  await invalidateOnChangeAfterCommit("transaction", actor.householdId);
  return getRefundLinks(actor, refundId);
}
