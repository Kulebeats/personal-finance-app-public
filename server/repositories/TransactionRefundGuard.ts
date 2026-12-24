import type { Account, Transaction } from "@shared/schema";
import { RefundLinkedError } from "../core/errors";
import { Money } from "../core/money";
import type { HouseholdContext } from "../middleware/householdGuard";
import type { TransactionType } from "../utils/withTransaction";
import {
  readLinkedPeers, refundAudience, refundsExceed, releaseRefundLink, sharesAudience, type LinkedPeer,
} from "./TransactionRefundLinkRepository";
import type { TransactionUpdateData } from "./TransactionSplitUpdate";

export interface LinkedRefundEdit {
  before: Transaction;
  data: TransactionUpdateData;
  /** The locked accounts the row leaves and joins; absent when the edit needed no account lock. */
  sourceAccount: Account | undefined;
  targetAccount: Account | undefined;
  /** The locked grant of whoever edits; absent for a background writer. */
  actor: HouseholdContext | undefined;
}

/**
 * FIN-06: keeps a refund link true while one of its rows is edited.
 *
 * Runs with the edited row locked, which freezes its links. An edit that
 * breaks a link to a row its editor can see is refused. A link to a row they
 * cannot see (its account was made private later) is dropped instead: a
 * refusal would reveal the hidden row. A background writer has no viewer, so
 * there a row with the same audience stands in for a visible one.
 * Category, date, split and note edits never break a link.
 */
export async function guardLinkedRefundEdit(tx: TransactionType, edit: LinkedRefundEdit): Promise<void> {
  const { before, data, sourceAccount, targetAccount, actor } = edit;
  const side = before.type === "income" ? "refund" : before.type === "expense" ? "original" : undefined;
  if (!side) return;

  const currency = before.currency ?? undefined;
  const amount = data.amount ?? before.amount;
  const amountChanged = !new Money(amount, currency).equals(new Money(before.amount, currency));
  const typeChanged = data.type !== undefined && data.type !== before.type;
  const audience = refundAudience(before, sourceAccount);
  const audienceChanged = sourceAccount !== undefined && audience !== refundAudience({
    isPrivate: data.isPrivate ?? before.isPrivate,
    ownerUserId: data.ownerUserId === undefined ? before.ownerUserId : data.ownerUserId,
  }, targetAccount);
  if (!amountChanged && !typeChanged && !audienceChanged) return;

  const peers = await readLinkedPeers(tx, side, before.id, actor);
  const linked = peers.filter(peer => peer.isLive);
  const alike = linked.filter(peer => sharesAudience(peer.audience, audience));
  const seen = linked.filter(peer => peer.isVisible || alike.includes(peer));
  const breaks = (links: LinkedPeer[]) => links.length > 0 && (typeChanged ||
    (amountChanged && (side === "refund" || refundsExceed(links, { amount, currency: before.currency }))));
  if (breaks(seen) || (audienceChanged && alike.length > 0)) throw new RefundLinkedError();

  // A new type ends every link, one to a deleted row included, so no reader meets a link its type contradicts.
  const dropped = typeChanged ? peers : breaks(linked) ? linked.filter(peer => !seen.includes(peer)) : [];
  for (const peer of dropped) {
    const refund = side === "refund" ? before : { id: peer.refundId, amount: peer.amount, currency: peer.currency };
    await releaseRefundLink(tx, refund, peer.originalId, { userId: actor?.userId ?? null });
  }
}
