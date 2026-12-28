/**
 * FIN-06 / R10.1 (owner ruling, 9 Dec 2026): a linked refund reduces spend in
 * the original expense's category and month, at the original expense's rate.
 * An unlinked refund stays income.
 */
import request from "supertest";
import { and, eq, getTableColumns } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { BudgetRecalculationPreview as Preview } from "@shared/budget-recalculation-preview";
import { accounts, auditLogs, budgetPeriods, budgets, categoryGroups, householdPreferences, households, transactionRefundLinks, transactions } from "@shared/schema";
import { randomUUID } from "node:crypto";
import { AIAnalyticsService } from "../../ai/ai.analytics.service";
import { db } from "../../../db";
import { BudgetDenominationUnavailable } from "../../../core/money/budget-denomination";
import { readCurrentCategoryBudgetLimits } from "../../../repositories/BudgetCurrentLimitRepository";
import { readBudgetProgressInputs } from "../../../repositories/BudgetProgressReadRepository";
import { budgetRepository } from "../../../repositories/BudgetRepository";
import { calculateBudgetSpentBatch } from "../../../repositories/BudgetSpendBatchQueries";
import { calendarClock } from "../../../services/householdCalendarToday";
import { a, actors, app, ids, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";
import {
  acceptanceRows, categoryBudget, clean, dining, flexBudget, groceries, group, groupBudget, link, privateAccount, row, seed,
  unbudgeted, ungrouped,
} from "./completion-fin06.linked-refund.fixture";

type ProgressRow = { id: string; spent: { amount: string; currency: string }; remaining: { amount: string; currency: string } };
const SEPTEMBER = 9, OCTOBER = 10;

const signed = (path: string, role: Role) => request(app).get(path).set("Cookie", actors.get(role)!.cookie)
  .set("X-Capital-Subject", actors.get(role)!.id).set("X-Capital-Household", a);
const getProgress = (month: number, role: Role = "member") => signed(`/api/budgets/progress?year=2026&month=${month}`, role);
const getPreview = (role: Role = "member", months = 2) => signed(`/api/budgets/recalculate/preview?months=${months}`, role);

/** Category and group limits are read in the budget mode that supports each. */
async function spent(month: number, role: Role = "member") {
  const read = async (budgetMode: "by_category" | "by_group") => {
    await db.update(categoryGroups).set({ budgetMode }).where(eq(categoryGroups.id, group));
    const rows = (await getProgress(month, role).expect(200)).body.data as ProgressRow[];
    return new Map(rows.map(item => [item.id, item.spent.amount]));
  };
  const byGroup = await read("by_group"), byCategory = await read("by_category");
  // A group with its own limit is Fixed, so none of it counts as Flexible.
  expect(byGroup.get(flexBudget)).toBe("0.00");
  return { category: byCategory.get(categoryBudget), group: byGroup.get(groupBudget), flex: byCategory.get(flexBudget) };
}
const everywhere = (amount: string) => ({ category: amount, group: amount, flex: amount });
async function suggestion(categoryId: string, role: Role = "member") {
  const data = (await getPreview(role).expect(200)).body.data as Preview;
  expect(data.periods).toEqual(["2026-09", "2026-10"]);
  const found = data.suggestions.find(item => item.categoryId === categoryId);
  return found && { total: found.historicalTotal.amount, average: found.amount.amount };
}
const septemberLimits = () => readCurrentCategoryBudgetLimits(a, actors.get("member")!.id, "ZMW", "2026-09-01", "2026-09-30");

describe("FIN-06 linked refunds in budget reads", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await seed();
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-11-15T12:00:00Z"));
  });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { await clean(); await stop(); });

  it("moves a linked refund into the original month at the original rate, and leaves an unlinked one as income", async () => {
    const { original, refund } = await acceptanceRows();
    expect(await spent(SEPTEMBER)).toEqual(everywhere("200.00"));
    expect(await spent(OCTOBER)).toEqual(everywhere("60.00"));
    expect(await suggestion(groceries)).toEqual({ total: "260.00", average: "130.00" });

    await link(refund, original);
    expect(await spent(SEPTEMBER)).toEqual(everywhere("150.00"));
    expect(await spent(OCTOBER)).toEqual(everywhere("60.00"));
    expect(await suggestion(groceries)).toEqual({ total: "210.00", average: "105.00" });

    const batch = await budgetRepository.batchCalculateSpent(a, [groceries], [group], "2026-09-01", "2026-09-30", "ZMW",
      new Map([[groceries, "expense"]]), new Map([[group, "expense"]]),
      { kind: "actor", actor: { householdId: a, userId: actors.get("member")!.id, role: "member" } });
    expect([batch.byCategoryId.get(groceries), batch.byCategoryGroupId.get(group), batch.flexTotal].map(String))
      .toEqual(["150.00", "150.00", "150.00"]);

    await db.delete(transactionRefundLinks).where(eq(transactionRefundLinks.refundTransactionId, refund));
    expect(await spent(SEPTEMBER)).toEqual(everywhere("200.00"));
  });

  it("recognizes a future refund at Lusaka midnight in the original month and refuses stale preview apply", async () => {
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, a));
    try {
      const { original, refund } = await acceptanceRows();
      await db.update(transactions).set({ date: "2026-11-12" }).where(eq(transactions.id, refund));
      await link(refund, original);
      const actor = { householdId: a, userId: actors.get("member")!.id, role: "member" as const };
      const batch = () => calculateBudgetSpentBatch(a, [groceries], [group], "2026-09-01", "2026-09-30", "ZMW",
        new Map([[groceries, "expense"]]), new Map([[group, "expense"]]), { kind: "actor", actor });
      const expectBatch = async (amount: string) => {
        const result = await batch();
        expect([result.byCategoryId.get(groceries), result.byCategoryGroupId.get(group), result.flexTotal].map(String))
          .toEqual([amount, amount, amount]);
      };
      const clock = vi.mocked(calendarClock.now);
      clock.mockReturnValue(new Date("2026-11-11T21:59:59Z"));
      await expectBatch("200.00");
      expect(await spent(SEPTEMBER)).toEqual(everywhere("200.00"));
      expect(await spent(OCTOBER)).toEqual(everywhere("60.00"));
      expect(await suggestion(groceries)).toEqual({ total: "260.00", average: "130.00" });
      const months = 3;
      const getApplyPreview = async () => (await getPreview("member", months).expect(200)).body.data as Preview;
      const shown = await getApplyPreview();
      const previewWindow = { targetPeriod: "2026-11", periods: ["2026-08", "2026-09", "2026-10"] };
      expect(shown).toMatchObject(previewWindow);
      const stale = shown.suggestions.find(item => item.categoryId === groceries);
      expect(stale).toEqual({
        categoryId: groceries, categoryGroupId: null,
        historicalTotal: { amount: "260.00", currency: "ZMW" },
        amount: { amount: "86.67", currency: "ZMW" },
        currentBudget: {
          id: categoryBudget, amount: { amount: "1000.00", currency: "ZMW" }, periodId: null, periodVersion: null,
        },
      });

      const state = async () => ({
        budgets: await db.select().from(budgets).where(eq(budgets.householdId, a)).orderBy(budgets.id),
        periods: await db.select(getTableColumns(budgetPeriods)).from(budgetPeriods)
          .innerJoin(budgets, eq(budgets.id, budgetPeriods.budgetId))
          .where(eq(budgets.householdId, a)).orderBy(budgetPeriods.id),
        audit: await db.select().from(auditLogs).where(eq(auditLogs.householdId, a)).orderBy(auditLogs.id),
      });
      clock.mockReturnValue(new Date("2026-11-11T22:00:00Z"));
      await expectBatch("150.00");
      expect(await spent(SEPTEMBER)).toEqual(everywhere("150.00"));
      expect(await spent(OCTOBER)).toEqual(everywhere("60.00"));
      expect(await suggestion(groceries)).toEqual({ total: "210.00", average: "105.00" });
      const refreshed = await getApplyPreview();
      expect(refreshed).toMatchObject(previewWindow);
      const fresh = refreshed.suggestions.find(item => item.categoryId === groceries);
      expect(fresh).toEqual({
        ...stale,
        historicalTotal: { amount: "210.00", currency: "ZMW" },
        amount: { amount: "70.00", currency: "ZMW" },
      });

      const beforeApply = await state();
      const postApply = () => request(app).post("/api/budgets/recalculate/apply").set("Cookie", actors.get("member")!.cookie)
        .set("X-Capital-Subject", actor.userId).set("X-Capital-Household", a);
      const operationId = randomUUID();
      const intent = { operationId, targetPeriod: shown.targetPeriod, months };
      const refused = await postApply().send({ ...intent, suggestions: [stale] }).expect(409);
      expect(refused.body).toMatchObject({
        success: false,
        error: { code: "CONFLICT", message: "Budget suggestions or access changed. Refresh the preview and confirm again." },
      });
      expect(await state()).toEqual(beforeApply);

      // The refreshed suggestion clears the same access, target month, and currency checks.
      const applied = await postApply().send({ ...intent, suggestions: [fresh] }).expect(200);
      expect(applied.body).toMatchObject({ success: true, data: { operationId, targetPeriod: "2026-11", appliedCount: 1 } });
      const saved = await state();
      expect(saved.periods).toMatchObject([{
        budgetId: categoryBudget, startDate: "2026-11-01", endDate: "2026-11-30", budgetAmount: "70.00", currency: "ZMW",
      }]);
      expect(saved.audit.find(entry => entry.id === operationId))
        .toMatchObject({ userId: actor.userId, entityType: "budget", action: "UPDATE" });
    } finally {
      await db.update(households).set({ timeZone: null }).where(eq(households.id, a));
    }
  });

  it("admits only reached native originals and refunds into the assistant's current month", async () => {
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, a));
    try {
      const original = await row({ type: "expense", amount: "100", date: "2026-11-05" });
      await link(await row({ type: "income", amount: "25", date: "2026-11-12" }), original);
      await row({ type: "expense", amount: "40", date: "2026-11-12" });
      const reader = new AIAnalyticsService();
      const actual = async () => (await reader.getBudgetStatus({ householdId: a, userId: actors.get("member")!.id, currency: "ZMW" }))
        .find(result => result.categoryId === groceries)?.spent.toString();
      const clock = vi.mocked(calendarClock.now);
      clock.mockReturnValue(new Date("2026-11-11T21:59:59Z"));
      expect(await actual()).toBe("100.00");
      clock.mockReturnValue(new Date("2026-11-11T22:00:00Z"));
      expect(await actual()).toBe("115.00");
      // November's stored limit must also be used while UTC is still in October.
      await db.insert(budgetPeriods).values({
        budgetId: categoryBudget, startDate: "2026-11-01", endDate: "2026-11-30", budgetAmount: "125.00", currency: "ZMW",
      });
      clock.mockReturnValue(new Date("2026-10-31T22:00:00Z"));
      const november = (await reader.getBudgetStatus({ householdId: a, userId: actors.get("member")!.id, currency: "ZMW" }))
        .find(result => result.categoryId === groceries);
      expect(november?.budgeted.toString()).toBe("125.00");
      expect(november?.spent.toString()).toBe("0.00");
    } finally {
      await db.update(households).set({ timeZone: null }).where(eq(households.id, a));
    }
  });

  it("keeps a reached linked refund out of income while its visible original is future-dated", async () => {
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, a));
    try {
      const original = await row({ type: "expense", amount: "35", date: "2026-11-12", categoryId: ungrouped });
      const refund = await row({ type: "income", amount: "5", date: "2026-11-11", categoryId: ungrouped });
      await link(refund, original);
      await row({ type: "income", amount: "7.25", date: "2026-11-11", categoryId: ungrouped });
      const actor = { householdId: a, userId: actors.get("member")!.id, role: "member" as const };
      const total = async (type: "income" | "expense") => {
        const result = await calculateBudgetSpentBatch(a, [ungrouped], [], "2026-11-01", "2026-11-30", "ZMW",
          new Map([[ungrouped, type]]), new Map(), { kind: "actor", actor }, false);
        return result.byCategoryId.get(ungrouped)?.toString();
      };
      const clock = vi.mocked(calendarClock.now);
      clock.mockReturnValue(new Date("2026-11-11T21:59:59Z"));
      expect(await total("income")).toBe("7.25");
      expect(await total("expense")).toBeUndefined();
      clock.mockReturnValue(new Date("2026-11-11T22:00:00Z"));
      expect(await total("income")).toBe("7.25");
      expect(await total("expense")).toBe("30.00");
    } finally {
      await db.update(households).set({ timeZone: null }).where(eq(households.id, a));
    }
  });

  it("defers over-refund validation until the offending refund's own day", async () => {
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, a));
    try {
      const original = await row({ type: "expense", amount: "100", date: "2026-09-10" });
      await link(await row({ type: "income", amount: "100.01", date: "2026-11-12" }), original);
      const clock = vi.mocked(calendarClock.now);
      clock.mockReturnValue(new Date("2026-11-11T21:59:59Z"));
      expect(await spent(SEPTEMBER)).toEqual(everywhere("100.00"));
      expect(await septemberLimits()).toMatchObject([{ categoryId: groceries, spent: "100.00" }]);
      clock.mockReturnValue(new Date("2026-11-11T22:00:00Z"));
      await getProgress(SEPTEMBER).expect(422);
      await expect(septemberLimits()).rejects.toBeInstanceOf(BudgetDenominationUnavailable);
    } finally {
      await db.update(households).set({ timeZone: null }).where(eq(households.id, a));
    }
  });

  it.each([
    ["pending", { pending: true }],
    ["pending by status", { status: "pending" as const }],
    ["excluded from budgets", { excludedFromBudget: true }],
    ["deleted", { deleted: true }],
  ])("ignores a linked refund that is %s", async (_name, state) => {
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense" });
    await link(await row({ amount: "25", date: "2026-10-12", type: "income", ...state }), original);
    expect(await spent(SEPTEMBER)).toEqual(everywhere("100.00"));
  });

  it("nets an ungrouped category instead of refusing it, and returns the refund to income once the original is deleted", async () => {
    const { original, refund } = await acceptanceRows(ungrouped);
    expect((await getPreview().expect(422)).body.error.code).toBe("FINANCIAL_DATA_UNAVAILABLE");

    await link(refund, original);
    expect(await suggestion(ungrouped)).toEqual({ total: "210.00", average: "105.00" });
    // An excluded original counts nowhere, and its refund does not turn into income.
    await db.update(transactions).set({ isExcludedFromBudget: true }).where(eq(transactions.id, original));
    expect(await suggestion(ungrouped)).toEqual({ total: "60.00", average: "30.00" });

    await db.delete(transactions).where(and(eq(transactions.householdId, a), eq(transactions.type, "expense")));
    const lone = await row({ amount: "100", date: "2026-09-10", type: "expense", currency: "USD", categoryId: ungrouped, deleted: true });
    await link(refund, lone);
    // USD 25 at October's own rate of 3.00, as plain income.
    expect(await suggestion(ungrouped)).toEqual({ total: "75.00", average: "37.50" });
  });

  it("shares a refund across splits in proportion, to the cent, including a split outside budgets", async () => {
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense",
      splits: [[groceries, "33.33"], [dining, "33.33"], [unbudgeted, "33.34"]] });
    expect(await spent(SEPTEMBER)).toEqual({ category: "33.33", group: "66.66", flex: "66.66" });
    // 10.00 shares as 3.33 + 3.34 + 3.33.
    await link(await row({ amount: "10", date: "2026-10-12", type: "income" }), original);
    expect(await spent(SEPTEMBER)).toEqual({ category: "30.00", group: "59.99", flex: "59.99" });
    // A second refund completes the original exactly.
    await link(await row({ amount: "90", date: "2026-10-13", type: "income" }), original);
    expect(await spent(SEPTEMBER)).toEqual(everywhere("0.00"));
  });

  it("reports unavailable, not a wrong total, when stored refunds exceed the original or differ in currency", async () => {
    // A larger expense on the same day must not hide the bad pair inside its sum.
    await row({ amount: "500", date: "2026-09-10", type: "expense" });
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense" });
    const refund = await row({ amount: "100.01", date: "2026-10-12", type: "income" });
    await link(refund, original);
    for (const change of [{}, { amount: "25", currency: "USD" }]) {
      if (Object.keys(change).length) await db.update(transactions).set(change).where(eq(transactions.id, refund));
      expect((await getProgress(SEPTEMBER).expect(422)).body.error.code).toBe("FINANCIAL_DATA_UNAVAILABLE");
      expect((await getPreview().expect(422)).body.error.code).toBe("FINANCIAL_DATA_UNAVAILABLE");
      await expect(septemberLimits()).rejects.toBeInstanceOf(BudgetDenominationUnavailable);
    }
    await db.update(transactions).set({ amount: "100", currency: "ZMW" }).where(eq(transactions.id, refund));
    expect(await spent(SEPTEMBER)).toEqual(everywhere("500.00"));
  });

  it.each([["not selected", dining], ["outside budgets", unbudgeted]])(
    "refuses an over-refunded original whose shortfall rounds into a split that is %s", async (_name, other) => {
      // 100.01 rounds to shares of 100.00 and 0.01, so groceries alone would net to a clean 0.00.
      const original = await row({ amount: "100", date: "2026-09-10", type: "expense", splits: [[other, "99.99"], [groceries, "0.01"]] });
      const refund = await row({ amount: "100.01", date: "2026-10-12", type: "income" });
      await link(refund, original);
      const selected = () => calculateBudgetSpentBatch(a, [groceries], [], "2026-09-01", "2026-09-30", "ZMW",
        new Map([[groceries, "expense"]]), new Map(),
        { kind: "actor", actor: { householdId: a, userId: actors.get("member")!.id, role: "member" } }, false);
      await expect(selected()).rejects.toBeInstanceOf(BudgetDenominationUnavailable);
      await expect(septemberLimits()).rejects.toBeInstanceOf(BudgetDenominationUnavailable);
      await getProgress(SEPTEMBER).expect(422);
      await getPreview().expect(422);

      // A full refund is valid, so the refusal above is about the extra cent.
      await db.update(transactions).set({ amount: "100" }).where(eq(transactions.id, refund));
      expect((await selected()).byCategoryId.size).toBe(0);
      expect(await septemberLimits()).toMatchObject([{ categoryId: groceries, spent: "0.00" }]);
      expect(await spent(SEPTEMBER)).toEqual(everywhere("0.00"));
    });

  it("nets the assistant's current-limit read and keeps its refusal of foreign spend", async () => {
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense", splits: [[groceries, "60"], [dining, "40"]] });
    await link(await row({ amount: "25", date: "2026-10-12", type: "income" }), original);
    expect(await septemberLimits()).toMatchObject([{ categoryId: groceries, spent: "45.00", currency: "ZMW" }]);

    const { original: foreign, refund } = await acceptanceRows();
    await link(refund, foreign);
    await expect(septemberLimits()).rejects.toBeInstanceOf(BudgetDenominationUnavailable);
  });

  it("changes nothing for a member who cannot see the pair", async () => {
    await row({ amount: "40", date: "2026-09-11", type: "expense" });
    const hidden = { owner: "owner" as const, isPrivate: true };
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense", ...hidden });
    await link(await row({ amount: "25", date: "2026-10-12", type: "income", ...hidden }), original);
    expect(await spent(SEPTEMBER, "member")).toEqual(everywhere("40.00"));
    expect(await spent(SEPTEMBER, "owner")).toEqual(everywhere("115.00"));
  });

  it("gives each viewer only the side they can see after one account becomes private", async () => {
    const account = await privateAccount("owner");
    await db.update(accounts).set({ isPrivate: false }).where(eq(accounts.id, account));
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense", categoryId: ungrouped, owner: "owner" });
    const refund = await row({ amount: "25", date: "2026-10-12", type: "income", categoryId: ungrouped, owner: "owner", accountId: account });
    await link(refund, original);
    expect(await suggestion(ungrouped, "member")).toEqual({ total: "75.00", average: "37.50" });

    await db.update(accounts).set({ isPrivate: true }).where(eq(accounts.id, account));
    expect(await suggestion(ungrouped, "member")).toEqual({ total: "100.00", average: "50.00" });
    expect(await suggestion(ungrouped, "owner")).toEqual({ total: "75.00", average: "37.50" });

    // The other way round, the member sees ordinary income and no reduced expense.
    await db.update(transactions).set({ accountId: account }).where(eq(transactions.id, original));
    await db.update(transactions).set({ accountId: ids.sharedAccount }).where(eq(transactions.id, refund));
    expect(await suggestion(ungrouped, "member")).toEqual({ total: "25.00", average: "12.50" });
    expect(await suggestion(ungrouped, "owner")).toEqual({ total: "75.00", average: "37.50" });
  });

  it("carries a late refund of last month's expense into this month's rollover", async () => {
    await db.update(householdPreferences).set({ autoRolloverBudget: true }).where(eq(householdPreferences.householdId, a));
    await db.update(budgets).set({ rolloverEnabled: true }).where(eq(budgets.id, categoryBudget));
    const { original, refund } = await acceptanceRows();
    const remaining = async () => ((await getProgress(OCTOBER).expect(200)).body.data as ProgressRow[])
      .find(item => item.id === categoryBudget)!.remaining.amount;
    expect(await remaining()).toBe("1740.00"); // 1000 + (1000 - 200) - 60
    await link(refund, original);
    expect(await remaining()).toBe("1790.00"); // 1000 + (1000 - 150) - 60
  });

  it("holds the refund and its account while an alert is published", async () => {
    const account = await privateAccount("member");
    const original = await row({ amount: "100", date: "2026-09-10", type: "expense", accountId: account });
    const refund = await row({ amount: "25", date: "2026-10-12", type: "income", accountId: ids.sharedAccount });
    await link(refund, original);
    const { lockTargets } = await readBudgetProgressInputs(a, 2026, SEPTEMBER,
      { kind: "actor", actor: { householdId: a, userId: actors.get("member")!.id, role: "member" } });
    expect(lockTargets?.transactions).toEqual([original, refund].sort());
    expect(lockTargets?.accounts).toEqual([account, ids.sharedAccount].sort());
  });
});
