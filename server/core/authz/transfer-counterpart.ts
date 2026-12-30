import { sql, type SQL } from "drizzle-orm";
import { accounts, transactions } from "@shared/schema";
import type { HouseholdContext } from "../../middleware/householdGuard";
import { qualified } from "../../services/grz/instrumentIdentity";
import { retainedAccountPredicate } from "./transaction-visibility";

/**
 * FIN-01: a transfer leg names its other side (account, rate, currencies and a
 * household amount taken from it), so those fields reach a reader only while that
 * account and the paired leg are theirs to see. A soft-deleted counterpart keeps
 * the audience it had. Read-time only: the booked pair is never rewritten.
 */
function counterpartVisible(actor: HouseholdContext): SQL<boolean> {
  return sql<boolean>`(exists (select 1 from ${accounts} where ${accounts.id} = ${qualified(transactions.transferAccountId)}
      and ${retainedAccountPredicate(actor)})
    and not exists (select 1 from transactions counterpart
      where counterpart.transfer_transaction_id = ${qualified(transactions.transferTransactionId)}
        and counterpart.id <> ${qualified(transactions.id)}
        and counterpart.is_private is not false and counterpart.owner_user_id is distinct from ${actor.userId}))`;
}

/** Spread over a transaction select list, after the table's own columns. */
export function transferCounterpartFields(actor: HouseholdContext) {
  const visible = counterpartVisible(actor);
  const only = <T>(column: Parameters<typeof qualified>[0]) => sql<T | null>`case when ${visible} then ${qualified(column)} end`;
  return {
    transferAccountId: only<string>(transactions.transferAccountId),
    fxRate: only<string>(transactions.fxRate),
    fxBaseCurrency: only<string>(transactions.fxBaseCurrency),
    fxQuoteCurrency: only<string>(transactions.fxQuoteCurrency),
    fxTimestamp: sql<Date | null>`case when ${visible} then ${qualified(transactions.fxTimestamp)} end`
      .mapWith(transactions.fxTimestamp),
    fxSource: only<string>(transactions.fxSource),
    convertedAmount: only<string>(transactions.convertedAmount),
  };
}
