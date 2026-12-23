import type { Account, Transaction } from "@shared/schema";
import { RefundLinkedError } from "../core/errors";
import { Money } from "../core/money";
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
  actorUserId: string | null;
}

/**
 * FIN-06: keeps a refund link true while one of its rows is edited.
 *
 * Runs with the edited row locked, which freezes its links. A link to a row
 * with the same audience is visible to whoever makes this edit, so breaking it
 * is refused. A link to a row with another audience (its account was made
 * private later) is dropped instead: a refusal would reveal the hidden row.
 * Category, date, split and note edits never break a link.
 */
export async function guardLinkedRefundEdit(tx: TransactionType, edit: LinkedRefundEdit): Promise<void> {
  const { before, data, sourceAccount, targetAccount, actorUserId } = edit;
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

  const linked = (await readLinkedPeers(tx, side, before.id)).filter(peer => peer.isLive);
  const seen = linked.filter(peer => sharesAudience(peer.audience, audience));
  const breaks = (peers: LinkedPeer[]) => peers.length > 0 && (typeChanged ||
    (amountChanged && (side === "refund" || refundsExceed(peers, { amount, currency: before.currency }))));
  if (breaks(seen) || (audienceChanged && seen.length > 0)) throw new RefundLinkedError();
  if (!breaks(linked)) return;

  for (const peer of linked.filter(candidate => !seen.includes(candidate))) {
    const refund = side === "refund" ? before : { id: peer.refundId, amount: peer.amount, currency: peer.currency };
    await releaseRefundLink(tx, refund, peer.originalId, { userId: actorUserId });
  }
}
