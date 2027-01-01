import type { ApiError } from "@/lib/api";
import { isOverfundRefusal, type AccountContributionInput } from "../hooks/useContributeFromAccount";

const PAYING_ACCOUNT_TYPES = ["checking", "savings", "cash"];

/** Accounts a contribution can be paid from. */
export function canPayContribution(account: { type: string }): boolean {
  return PAYING_ACCOUNT_TYPES.includes(account.type.toLowerCase());
}

/** What the server's replay digest binds: everything but the over-fund confirmation. */
export type ContributionRequest = Omit<AccountContributionInput, "confirmOverfund">;

export interface SentContribution {
  key: string;
  request: ContributionRequest;
  /** A send of it ended without saying whether it was recorded; a later refusal does not settle that. */
  isUnanswered?: boolean;
}

/**
 * The request to send under `key`: the one first sent with that key, unchanged,
 * or a new one built now. A refetch between a lost response and the retry (a
 * budget category or account currency resolved again) cannot change what the
 * key sends, so the retry replays instead of conflicting (#245, round 5).
 */
export function contributionRequestFor(
  sent: SentContribution | null,
  key: string,
  build: () => ContributionRequest,
): SentContribution {
  return sent?.key === key ? sent : { key, request: build() };
}

/**
 * What to keep after a send fails. A definite refusal wrote nothing, so the next
 * submit builds the request again, with the category or currency as now resolved.
 * A network failure, a 5xx or a 404 (the goal is read again after the commit) may
 * have written it, and the over-fund 409 is answered by the same request confirmed,
 * so those keep it (#245 round 6, P2-3). Once an outcome is unknown, only an edit
 * of the form, which takes a new key, starts another contribution.
 */
export function afterContributionFailure<T extends SentContribution>(sent: T | null, error: unknown): T | null {
  const status = error instanceof Error ? (error as ApiError).status : undefined;
  if (!sent || isOverfundRefusal(error)) return sent;
  const isRefused = status !== undefined && status >= 400 && status < 500 && status !== 404;
  if (!isRefused) return { ...sent, isUnanswered: true };
  return sent.isUnanswered ? sent : null;
}
