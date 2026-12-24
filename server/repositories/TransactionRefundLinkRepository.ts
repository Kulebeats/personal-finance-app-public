/**
 * FIN-06: storage for refund links, shared by the link service and the edit guard.
 *
 * A link can only be written, changed or judged while both of its transaction
 * rows are locked, so holding either row keeps that row's links as they are.
 */
import { and, desc, eq, sql } from "drizzle-orm";
import { accounts, grzTBills, transactionRefundLinks, transactions } from "@shared/schema";
import { visibleTransactionPredicate } from "../core/authz/transaction-visibility";
import { Money } from "../core/money";
import type { db } from "../db";
import type { HouseholdContext } from "../middleware/householdGuard";
import { businessAuditService } from "../services/BusinessAuditService";
import { couponCashDescriptionFields, identifiedCouponCash } from "../services/grz/couponCashDescription";
import type { TransactionType } from "../utils/withTransaction";

export type RefundLinkSide = "refund" | "original";
type Restricted = { isPrivate: boolean; ownerUserId: string | null };
type RefundAccount = Restricted & { deletedAt: Date | null };

/** The audience of a row nobody restricts: the whole household. */
export const HOUSEHOLD_AUDIENCE = "";

/**
 * Who can see a row, as a comparable key: the members it is restricted to, or
 * null when its account is deleted and nobody can. Two rows with the same key
 * are seen by the same members, so naming one to a viewer of the other reveals nothing.
 */
export function refundAudience(row: Restricted, account: RefundAccount | undefined): string | null {
  if (!account || account.deletedAt !== null) return null;
  const owners = [row, account].filter(part => part.isPrivate).map(part => part.ownerUserId ?? "nobody");
  return Array.from(new Set(owners)).sort().join(" ") || HOUSEHOLD_AUDIENCE;
}

export function sharesAudience(left: string | null, right: string | null): boolean {
  return left !== null && left === right;
}

/** The row at the other end of a link. */
export interface LinkedPeer {
  refundId: string;
  originalId: string;
  amount: string;
  currency: string | null;
  isLive: boolean;
  audience: string | null;
  /** The viewer can open this row, so a refusal that points at it tells them nothing new. */
  isVisible: boolean;
}

function linkEnds(side: RefundLinkSide) {
  return side === "refund"
    ? { own: transactionRefundLinks.refundTransactionId, peer: transactionRefundLinks.originalTransactionId }
    : { own: transactionRefundLinks.originalTransactionId, peer: transactionRefundLinks.refundTransactionId };
}

/**
 * Every link of a locked row, hidden and dead ones included: never return these to a caller.
 * Without a viewer (a background writer) no peer counts as visible.
 */
export async function readLinkedPeers(
  tx: TransactionType, side: RefundLinkSide, id: string, viewer: HouseholdContext | undefined,
): Promise<LinkedPeer[]> {
  const { own, peer } = linkEnds(side);
  const rows = await tx.select({
    refundId: transactionRefundLinks.refundTransactionId,
    originalId: transactionRefundLinks.originalTransactionId,
    row: { amount: transactions.amount, currency: transactions.currency, deletedAt: transactions.deletedAt,
      isPrivate: transactions.isPrivate, ownerUserId: transactions.ownerUserId },
    account: { isPrivate: accounts.isPrivate, ownerUserId: accounts.ownerUserId, deletedAt: accounts.deletedAt },
    isVisible: viewer ? sql<boolean>`${visibleTransactionPredicate(viewer)}` : sql<boolean>`false`,
  }).from(transactionRefundLinks)
    .innerJoin(transactions, eq(transactions.id, peer))
    .innerJoin(accounts, eq(accounts.id, transactions.accountId))
    .where(eq(own, id)).orderBy(transactionRefundLinks.refundTransactionId);
  return rows.map(({ refundId, originalId, row, account, isVisible }) => ({
    refundId, originalId, isVisible, amount: row.amount, currency: row.currency,
    isLive: row.deletedAt === null, audience: refundAudience(row, account),
  }));
}

/** The rows at the other end of a transaction's links, only those this viewer can see. */
export function readVisiblePeers(reader: Pick<typeof db, "select">, actor: HouseholdContext, side: RefundLinkSide, id: string) {
  const { own, peer } = linkEnds(side);
  return reader.select({ id: transactions.id, name: couponCashDescriptionFields().name, date: transactions.date,
    amount: transactions.amount, currency: transactions.currency })
    .from(transactionRefundLinks).innerJoin(transactions, eq(transactions.id, peer))
    .where(and(eq(own, id), visibleTransactionPredicate(actor)))
    .orderBy(desc(transactions.date), transactions.id);
}

export function refundsExceed(refunds: ReadonlyArray<{ amount: string }>, original: { amount: string; currency: string | null }): boolean {
  // Every linked row is stored in the original's currency, so no conversion is involved.
  const currency = original.currency ?? undefined;
  const total = refunds.reduce((sum, refund) => sum.add(new Money(refund.amount, currency)), Money.zero(currency));
  return total.gt(new Money(original.amount, currency));
}

export interface RefundLinkAudit {
  userId: string | null;
  /** Null keeps the row out of the household's audience, as for any private write. */
  householdId: string | null;
  ipAddress?: string;
}
type LinkedRefund = { id: string; amount: string; currency: string | null };

const auditDetails = (refund: LinkedRefund, originalTransactionId: string) =>
  ({ originalTransactionId, amount: refund.amount, currency: refund.currency });

export async function insertRefundLink(
  tx: TransactionType, householdId: string, refund: LinkedRefund, originalId: string, audit: RefundLinkAudit,
): Promise<void> {
  await tx.insert(transactionRefundLinks).values({
    refundTransactionId: refund.id, originalTransactionId: originalId, householdId, linkedBy: audit.userId });
  await businessAuditService.log({ tx, ...audit, action: "LINK", entityType: "transaction", entityId: refund.id,
    details: auditDetails(refund, originalId) });
}

export async function deleteRefundLink(
  tx: TransactionType, refund: LinkedRefund, originalId: string, audit: RefundLinkAudit, extraDetails: { released?: true } = {},
): Promise<void> {
  const deleted = await tx.delete(transactionRefundLinks).where(and(
    eq(transactionRefundLinks.refundTransactionId, refund.id), eq(transactionRefundLinks.originalTransactionId, originalId),
  )).returning({ id: transactionRefundLinks.refundTransactionId });
  if (deleted.length === 0) return;
  await businessAuditService.log({ tx, ...audit, action: "UNLINK", entityType: "transaction", entityId: refund.id,
    details: { ...auditDetails(refund, originalId), ...extraDetails } });
}

/**
 * Drops a link whose other side the caller cannot see. Refusing their change
 * instead would tell them that a hidden row exists, so the only trace is an
 * audit row outside the household's audience.
 */
export function releaseRefundLink(
  tx: TransactionType, refund: LinkedRefund, originalId: string, actor: Pick<RefundLinkAudit, "userId" | "ipAddress">,
): Promise<void> {
  return deleteRefundLink(tx, refund, originalId, { ...actor, householdId: null }, { released: true });
}

/** Coupon and T-bill interest is matched to its security, so it cannot also be a refund. */
export async function isSecurityIncome(tx: TransactionType, id: string): Promise<boolean> {
  const [row] = await tx.select({ id: transactions.id }).from(transactions).where(and(eq(transactions.id, id),
    sql`(${identifiedCouponCash()} or exists (select 1 from ${grzTBills} where ${grzTBills.maturityIncomeTxId} = ${transactions.id}))`,
  )).limit(1);
  return row !== undefined;
}
