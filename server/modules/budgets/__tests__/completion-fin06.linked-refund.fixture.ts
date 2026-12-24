import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import {
  accounts, budgets, categories, categoryGroups, householdFxRateOverrides, householdPreferences, households,
  transactionRefundLinks, transactions, transactionSplits,
} from "@shared/schema";
import { db } from "../../../db";
import { a, actors, ids, resetAccountsAndMembership, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

export const group = randomUUID(), groceries = randomUUID(), dining = randomUUID();
export const unbudgeted = randomUUID(), ungrouped = randomUUID();
export const categoryBudget = randomUUID(), groupBudget = randomUUID(), flexBudget = randomUUID();
export const SEPTEMBER_RATE = "2", OCTOBER_RATE = "3";

type Row = { amount: string; date: string; type: "expense" | "income"; currency?: string; categoryId?: string; owner?: Role;
  accountId?: string; isPrivate?: boolean; pending?: boolean; status?: "pending" | "cleared"; excludedFromBudget?: boolean;
  excludedFromReports?: boolean; deleted?: boolean; splits?: ReadonlyArray<readonly [categoryId: string, amount: string]> };

export async function row(input: Row) {
  const id = randomUUID();
  await db.insert(transactions).values({ id, householdId: a, accountId: input.accountId ?? ids.sharedAccount,
    ownerUserId: actors.get(input.owner ?? "member")!.id, categoryId: input.categoryId ?? groceries, date: input.date,
    name: `Synthetic FIN-06 ${input.type}`, amount: input.amount, currency: input.currency ?? "ZMW", type: input.type,
    isPrivate: input.isPrivate ?? false, isPending: input.pending ?? false, status: input.status ?? "cleared",
    isExcludedFromBudget: input.excludedFromBudget ?? false, isExcludedFromReports: input.excludedFromReports ?? false,
    deletedAt: input.deleted ? new Date("2026-10-20T12:00:00Z") : null });
  if (input.splits) await db.insert(transactionSplits).values(input.splits
    .map(([categoryId, amount], displayOrder) => ({ transactionId: id, categoryId, amount, displayOrder })));
  return id;
}

/** Stored directly: these are reader tests, so no writer rule is involved. */
export async function link(refundTransactionId: string, originalTransactionId: string) {
  await db.insert(transactionRefundLinks).values({ refundTransactionId, originalTransactionId, householdId: a });
}

/** Board 5620: Sept USD 100 at 2.00, Oct ZMW 60, and a USD 25 refund received in Oct, when the rate is 3.00. */
export async function acceptanceRows(categoryId = groceries) {
  const original = await row({ amount: "100", date: "2026-09-10", type: "expense", currency: "USD", categoryId });
  await row({ amount: "60", date: "2026-10-05", type: "expense", categoryId });
  const refund = await row({ amount: "25", date: "2026-10-12", type: "income", currency: "USD", categoryId });
  return { original, refund };
}

export async function privateAccount(role: Role) {
  const id = randomUUID();
  await db.insert(accounts).values({ id, householdId: a, name: "Synthetic FIN-06 private account", type: "checking",
    currency: "ZMW", isPrivate: true, ownerUserId: actors.get(role)!.id });
  return id;
}

export async function clean() {
  await db.delete(transactions).where(eq(transactions.householdId, a));
  await db.delete(budgets).where(eq(budgets.householdId, a));
  await db.delete(categories).where(eq(categories.householdId, a));
  await db.delete(categoryGroups).where(eq(categoryGroups.householdId, a));
  await db.delete(householdFxRateOverrides).where(eq(householdFxRateOverrides.householdId, a));
}

export async function seed() {
  await resetAccountsAndMembership();
  await clean();
  await db.update(households).set({ currency: "ZMW" }).where(eq(households.id, a));
  await db.insert(householdPreferences).values({ householdId: a, autoRolloverBudget: false, rolloverPercentage: 100 })
    .onConflictDoUpdate({ target: householdPreferences.householdId, set: { autoRolloverBudget: false, rolloverPercentage: 100 } });
  await db.insert(categoryGroups).values({ id: group, householdId: a, name: "FIN-06 expenses", type: "expenses", budgetMode: "by_category", displayOrder: 0 });
  await db.insert(categories).values([
    { id: groceries, name: "FIN-06 groceries", groupId: group, includeInBudget: true },
    { id: dining, name: "FIN-06 dining", groupId: group, includeInBudget: true },
    { id: unbudgeted, name: "FIN-06 outside budgets", groupId: group, includeInBudget: false },
    { id: ungrouped, name: "FIN-06 ungrouped", groupId: null, includeInBudget: true },
  ].map((category, displayOrder) => ({ ...category, householdId: a, isArchived: false, displayOrder })));
  await db.insert(budgets).values([
    { id: categoryBudget, name: "FIN-06 category", categoryId: groceries },
    { id: groupBudget, name: "FIN-06 group", categoryGroupId: group },
    { id: flexBudget, name: "FIN-06 flex", isFlexBucket: true },
  ].map(budget => ({ ...budget, householdId: a, amount: "1000", currency: "ZMW", period: "monthly" as const,
    createdAt: new Date("2026-09-01T00:00:00Z"), updatedAt: new Date("2026-09-01T00:00:00Z"),
    createdMonth: "2026-09-01", limitSinceMonth: "2026-09-01" })));
  await db.insert(householdFxRateOverrides).values([
    { effectiveDate: "2026-09-01", validThrough: "2026-09-30", rate: SEPTEMBER_RATE },
    { effectiveDate: "2026-10-01", validThrough: "2026-10-31", rate: OCTOBER_RATE },
  ].map(quote => ({ ...quote, householdId: a, actorUserId: actors.get("owner")!.id, fromCurrency: "USD", toCurrency: "ZMW" })));
}
