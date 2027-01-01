import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { budgets, categories, categoryGroups, householdPreferences, transactions } from "@shared/schema";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { a, actors, app, b, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const incomeGroup = randomUUID(), incomeCategoryGroup = randomUUID();
const expenseGroup = randomUUID(), expenseCategoryGroup = randomUUID();
const groupReceipts = randomUUID(), categoryReceipts = randomUUID(), foreignReceipts = randomUUID();
const earlierReceipts = randomUUID(), groupSpend = randomUUID(), categorySpend = randomUUID(), ungrouped = randomUUID();
const groupIncomeBudget = randomUUID(), categoryIncomeBudget = randomUUID(), foreignIncomeBudget = randomUUID();
const earlierIncomeBudget = randomUUID(), groupExpenseBudget = randomUUID(), categoryExpenseBudget = randomUUID();
const ungroupedBudget = randomUUID(), flexBudget = randomUUID();

const monthStart = "2026-02-01";
const at = new Date(`${monthStart}T12:00:00Z`);
const money = (amount: string) => ({ amount, currency: "ZMW" });

function read(kind: "progress" | "alerts", role: "owner" | "member" | "outsider" = "member") {
  const actor = actors.get(role)!;
  return request(app).get(`/api/budgets/${kind}?year=2026&month=2`)
    .set("Cookie", actor.cookie).set("X-Capital-Subject", actor.id).set("X-Capital-Household", role === "outsider" ? b : a);
}

function expectedBudget(
  id: string, budgetDirection: "income" | "expense", amount: string, spent: string, remaining: string, carry = "0.00",
) {
  return expect.objectContaining({
    id, budgetDirection, amount: money(amount), spent: money(spent), remaining: money(remaining), rolloverIn: money(carry),
  });
}

function expectedWithheld(id: string, currency: string, code: string) {
  return expect.objectContaining({ id, budgetDirection: "income", currency, reason: expect.objectContaining({ code }) });
}

beforeAll(async () => {
  await start();
  await resetAccountsAndMembership();
  const rollover = { autoRolloverBudget: true, rolloverPercentage: 100 };
  await db.insert(householdPreferences).values({ householdId: a, ...rollover })
    .onConflictDoUpdate({ target: householdPreferences.householdId, set: rollover });
  await db.insert(categoryGroups).values([
    { id: incomeGroup, name: "Group receipts", type: "income", budgetMode: "by_group" },
    { id: incomeCategoryGroup, name: "Individual receipts", type: "income", budgetMode: "by_category" },
    { id: expenseGroup, name: "Grouped expenses", type: "expense", budgetMode: "by_group" },
    { id: expenseCategoryGroup, name: "Individual expenses", type: "expenses", budgetMode: "by_category" },
  ].map((group, displayOrder) => ({ ...group, householdId: a, displayOrder })));
  await db.insert(categories).values([
    { id: groupReceipts, name: "Grouped receipt", groupId: incomeGroup },
    { id: categoryReceipts, name: "Individual receipt", groupId: incomeCategoryGroup },
    { id: foreignReceipts, name: "Foreign limit receipts", groupId: incomeCategoryGroup },
    { id: earlierReceipts, name: "Earlier limit receipts", groupId: incomeCategoryGroup },
    { id: groupSpend, name: "Grouped expense", groupId: expenseGroup },
    { id: categorySpend, name: "Individual expense", groupId: expenseCategoryGroup },
    { id: ungrouped, name: "Ungrouped flow", groupId: null },
  ].map((category, displayOrder) => ({ ...category, householdId: a, includeInBudget: true, displayOrder })));
  await db.insert(budgets).values([
    { id: groupIncomeBudget, name: "Grouped receipts budget", categoryGroupId: incomeGroup, amount: "200.00" },
    { id: categoryIncomeBudget, name: "Receipt budget with carry", categoryId: categoryReceipts, amount: "100.00",
      rolloverEnabled: true, rolloverAmount: "15.00" },
    { id: foreignIncomeBudget, name: "Foreign limit receipt budget", categoryId: foreignReceipts, amount: "50.00", currency: "USD" },
    { id: earlierIncomeBudget, name: "Receipt budget with missing history", categoryId: earlierReceipts, amount: "60.00",
      rolloverEnabled: true, createdMonth: "2026-01-01" },
    { id: groupExpenseBudget, name: "Grouped expenses budget", categoryGroupId: expenseGroup, amount: "100.00" },
    { id: categoryExpenseBudget, name: "Individual expense budget", categoryId: categorySpend, amount: "80.00" },
    { id: ungroupedBudget, name: "Ungrouped budget", categoryId: ungrouped, amount: "15.00" },
    { id: flexBudget, name: "Flexible budget", isFlexBucket: true, amount: "300.00" },
  ].map(row => ({
    householdId: a, currency: "ZMW", createdAt: at, updatedAt: at, createdMonth: monthStart, limitSinceMonth: monthStart, ...row,
  })));

  const owner = actors.get("owner")!.id;
  const activity = [
    { categoryId: groupReceipts, type: "income", amount: "125.00" },
    { categoryId: categoryReceipts, type: "income", amount: "20.00" },
    { categoryId: categoryReceipts, type: "income", amount: "7.00", accountId: ids.privateAccount },
    { categoryId: groupSpend, type: "expense", amount: "90.25" },
    { categoryId: categorySpend, type: "expense", amount: "32.50" },
    { categoryId: categorySpend, type: "expense", amount: "9.00", accountId: ids.privateAccount },
    { categoryId: ungrouped, type: "expense", amount: "4.75" },
    { categoryId: ungrouped, type: "income", amount: "21.00" },
  ] as const;
  await db.insert(transactions).values(activity.map(flow => ({
    householdId: a, accountId: ids.sharedAccount, ownerUserId: owner, date: "2026-02-15",
    name: "Synthetic budget direction posting", currency: "ZMW", isPending: false, ...flow,
  })));
}, 20_000);

beforeEach(() => {
  vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-02-28T12:00:00Z"));
});
afterEach(() => { vi.restoreAllMocks(); });
afterAll(stop);

it.each([
  { role: "member", receipts: "20.00", receiptRemaining: "95.00", expenses: "32.50", expenseRemaining: "47.50", flexRemaining: "267.50" },
  { role: "owner", receipts: "27.00", receiptRemaining: "88.00", expenses: "41.50", expenseRemaining: "38.50", flexRemaining: "258.50" },
] as const)("labels signed $role progress without changing what it counts", async ({
  role, receipts, receiptRemaining, expenses, expenseRemaining, flexRemaining,
}) => {
  const { body } = await read("progress", role).expect(200);
  expect(body.success).toBe(true);
  expect(body.data).toHaveLength(6);
  expect(body.data).toEqual(expect.arrayContaining([
    expectedBudget(groupIncomeBudget, "income", "200.00", "125.00", "75.00"),
    expectedBudget(categoryIncomeBudget, "income", "100.00", receipts, receiptRemaining, "15.00"),
    expectedBudget(groupExpenseBudget, "expense", "100.00", "90.25", "9.75"),
    expectedBudget(categoryExpenseBudget, "expense", "80.00", expenses, expenseRemaining),
    expectedBudget(ungroupedBudget, "expense", "15.00", "4.75", "10.25"),
    expectedBudget(flexBudget, "expense", "300.00", expenses, flexRemaining),
  ]));
  expect(body.meta.unavailableBudgets).toHaveLength(2);
  expect(body.meta.unavailableBudgets).toEqual(expect.arrayContaining([
    expectedWithheld(foreignIncomeBudget, "USD", "BUDGET_CURRENCY_MISMATCH"),
    expectedWithheld(earlierIncomeBudget, "ZMW", "BUDGET_ROLLOVER_HISTORY_UNAVAILABLE"),
  ]));
});

it("keeps the signed outsider's progress and withheld rows scoped to their own household", async () => {
  const { body } = await read("progress", "outsider").expect(200);
  expect(body.data).toEqual([]);
  expect(body.meta.unavailableBudgets).toEqual([]);
});

it("keeps the existing alerts response shape and values", async () => {
  const { body } = await read("alerts").expect(200);
  expect(body.data).toEqual([expect.objectContaining({
    budget: expect.objectContaining({ id: groupExpenseBudget }),
    spent: money("90.25"), percentUsed: 90.25, alertLevel: "warning",
  })]);
  expect(body.data[0].budget).not.toHaveProperty("budgetDirection");
  expect(body.meta.unavailableBudgets).toHaveLength(2);
  for (const row of body.meta.unavailableBudgets) expect(row).not.toHaveProperty("budgetDirection");
});
