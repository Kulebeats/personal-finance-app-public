import { eq, and, or, isNull, sql } from "drizzle-orm";
import { db } from "../db";
import { accounts } from "@shared/schema";

/**
 * Read-only account queries extracted verbatim from AccountRepository (Rule 2
 * LOC limit). AccountRepository keeps same-named methods that delegate here,
 * so callers and mocks of `accountRepository` are unchanged.
 */

export type NetWorthBalanceRow = {
  id: string;
  balance: string;
  isAsset: boolean;
  type: string;
  currency: string;
};

/**
 * Get account balances for net worth calculation
 * Returns only visible, non-hidden, non-deleted, non-excluded accounts
 * TODO-005: Now honors excludeFromNetWorth and isArchived flags
 */
export async function getBalancesForNetWorth(
  householdId: string,
  userId?: string,
  options?: { includeArchived?: boolean },
): Promise<NetWorthBalanceRow[]> {
  const conditions = [
    eq(accounts.householdId, householdId),
    isNull(accounts.deletedAt),
    eq(accounts.isHidden, false),
    eq(accounts.excludeFromNetWorth, false), // TODO-005: Exclude accounts marked as excluded
  ];

  // Default: exclude archived unless explicitly requested
  if (!options?.includeArchived) {
    conditions.push(eq(accounts.isArchived, false));
  }

  // Enforce visibility at the SQL layer when a user context is provided
  if (userId) {
    conditions.push(
      or(eq(accounts.isPrivate, false), eq(accounts.ownerUserId, userId))!,
    );
  }

  const balanceExpression = sql<string>`
    CASE
      WHEN ${accounts.type} IN ('real_estate', 'vehicle')
        AND ${accounts.estimatedValue} IS NOT NULL
        THEN ${accounts.estimatedValue}
      ELSE ${accounts.balance}
    END
  `;

  const results = await db
    .select({
      id: accounts.id,
      balance: balanceExpression,
      isAsset: accounts.isAsset,
      type: accounts.type,
      currency: accounts.currency,
      isPrivate: accounts.isPrivate,
      ownerUserId: accounts.ownerUserId,
    })
    .from(accounts)
    .where(and(...conditions));

  if (userId) {
    return results.map(({ isPrivate, ownerUserId, ...rest }) => rest);
  }

  return results.map(({ isPrivate, ownerUserId, ...rest }) => rest);
}

/**
 * Count accounts in a household
 */
export async function countByHousehold(householdId: string): Promise<number> {
  const result = await db
    .select({ count: sql<number>`count(*)` })
    .from(accounts)
    .where(
      and(eq(accounts.householdId, householdId), isNull(accounts.deletedAt)),
    );
  return Number(result[0]?.count ?? 0);
}

/**
 * Get next display order value
 */
export async function getNextDisplayOrder(householdId: string): Promise<number> {
  const result = await db
    .select({ maxOrder: sql<number>`COALESCE(MAX(display_order), -1)` })
    .from(accounts)
    .where(eq(accounts.householdId, householdId));
  return (result[0]?.maxOrder ?? -1) + 1;
}
