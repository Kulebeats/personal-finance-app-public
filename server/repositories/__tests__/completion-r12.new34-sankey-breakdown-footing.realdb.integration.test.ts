/**
 * NEW-34 (RC-11): Sankey and spending-breakdown totals reconcile with cash flow,
 * and their parts foot to them — REAL DB, plus one HTTP read-back.
 *
 * Fixture (Lusaka household, base ZMW, October 2026): ZMW 1000.00 income, and
 * SZL 1.25 of spending in each of two categories in two groups, with SZL→ZMW at
 * 24.33. Each part converts to 30.4125; together they are 60.825.
 *
 * Residual policy (R12): every screen's total is the precise sum rounded once,
 * 60.83, the figure cash flow shows for October. Before the fix the parts were
 * each rounded on their own (30.41 + 30.41 = 60.82) and the leftover cent went
 * nowhere: the links and items missed the total, and income minus expenses
 * missed savings. Now the parts are floored and the leftover cent goes to the
 * largest remainder (30.42 + 30.41), the same in every grouping and mode.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "crypto";
import { and, eq, inArray } from "drizzle-orm";
import { accounts, categories, categoryGroups, providerFxQuotes, householdMembers, households, transactions, users } from "@shared/schema";
import { db } from "../../db";
import { providerFlowObservation } from "../../testing/fixtures/provider-flow-observation";
import { Money } from "../../core/money";
import express from "express";
import request from "supertest";
import { cashflowReportRepository } from "../reports/CashflowReportRepository";
import { compositeReportRepository } from "../reports/CompositeReportRepository";
import { reportsSpendingController } from "../../modules/reports/reports.spending.controller";
import { spendingReportRepository } from "../reports/SpendingReportRepository";
import { createTestUser } from "../../__tests__/fixtures";

const FOREIGN = "SZL";
const RANGE = { from: "2026-10-01", to: "2026-10-31" };
const zmw = (value: string) => new Money(value, "ZMW");
const sorted = (values: string[]) => [...values].sort();
const sum = (values: string[]) => values.reduce((total, value) => total.add(zmw(value)), Money.zero("ZMW")).toString();

describe("NEW-34 Sankey and spending-breakdown footing — real DB", () => {
  const householdId = randomUUID();
  const zmwAccountId = randomUUID();
  const foreignAccountId = randomUUID();
  const groupIds = [randomUUID(), randomUUID()];
  const categoryIds = [randomUUID(), randomUUID()];
  const rateId = randomUUID();
  let userId: string;

  beforeAll(async () => {
    const user = createTestUser({ email: `new34s-${randomUUID().slice(0, 8)}@example.test`, username: `n34s-${randomUUID().slice(0, 12)}` });
    userId = user.id;
    await db.insert(households).values({ id: householdId, name: "Sankey footing HH", currency: "ZMW", timeZone: "Africa/Lusaka" });
    await db.insert(users).values({
      id: user.id, email: user.email, username: user.username, passwordHash: user.passwordHash, fullName: user.fullName, emailVerified: true,
    });
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
    await db.insert(accounts).values([
      { id: zmwAccountId, householdId, name: "Salary", type: "checking", currency: "ZMW",
        initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: null },
      { id: foreignAccountId, householdId, name: "Mbabane card", type: "checking", currency: FOREIGN,
        initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: null },
    ]);
    await db.insert(categoryGroups).values(groupIds.map((id, index) =>
      ({ id, householdId, name: `Footing group ${index + 1}`, type: "expenses", budgetMode: "by_category", displayOrder: index })));
    await db.insert(categories).values(categoryIds.map((id, index) =>
      ({ id, householdId, groupId: groupIds[index], name: `Footing category ${index + 1}`, displayOrder: index })));
    await db.insert(providerFxQuotes).values(providerFlowObservation({ id: rateId, fromCurrency: FOREIGN, rate: "24.3300", effectiveDate: "2026-10-12" }));
    const row = (accountId: string, type: "income" | "expense", currency: string, amount: string, name: string, categoryId: string | null) =>
      ({ householdId, accountId, type, currency, date: "2026-10-12", amount, name, categoryId, isPrivate: false, ownerUserId: null });
    await db.insert(transactions).values([
      row(zmwAccountId, "income", "ZMW", "1000.00", "October salary", null),
      row(foreignAccountId, "expense", FOREIGN, "1.25", "Coffee", categoryIds[0]),
      row(foreignAccountId, "expense", FOREIGN, "1.25", "Bread", categoryIds[1]),
    ]);
  });

  afterAll(async () => {
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.delete(providerFxQuotes).where(and(eq(providerFxQuotes.id, rateId), eq(providerFxQuotes.fromCurrency, FOREIGN)));
    await db.delete(categories).where(inArray(categories.id, categoryIds));
    await db.delete(categoryGroups).where(inArray(categoryGroups.id, groupIds));
    await db.delete(accounts).where(eq(accounts.householdId, householdId));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
    await db.delete(users).where(inArray(users.id, [userId]));
  });

  it("cash flow's October expenses are the precise sum rounded once: the figure every other screen must show", async () => {
    const report = await cashflowReportRepository.getCashflow(householdId, { ...RANGE, interval: "month", scope: "household", userId });
    expect(report.totals.expenses.amount).toBe("60.83");
  });

  it("Sankey: expenses match cash flow, the group links foot to them, and every link from income adds up to income", async () => {
    const report = await compositeReportRepository.getSankey(householdId, {
      ...RANGE, userId, mode: "income_to_expense_groups", includeSavingsNode: true,
    });
    const fromIncome = report.sankey.links.filter((link) => link.source === "synthetic:income");
    const groupLinks = fromIncome.filter((link) => link.target !== "synthetic:savings");
    expect(sorted(groupLinks.map((link) => link.value.amount))).toEqual(["30.41", "30.42"]);
    expect(report.totals.expenses.amount).toBe("60.83");
    expect(report.totals.income.amount).toBe("1000.00");
    expect(report.totals.savings.amount).toBe("939.17");
    expect(sum(groupLinks.map((link) => link.value.amount))).toBe(report.totals.expenses.amount);
    expect(sum(fromIncome.map((link) => link.value.amount))).toBe(report.totals.income.amount);
    expect(zmw(report.totals.income.amount).subtract(zmw(report.totals.expenses.amount)).toString())
      .toBe(report.totals.savings.amount);
  });

  it.each([
    ["account_to_expense_groups", "categoryGroup:"],
    ["expense_groups_to_categories", "category:"],
  ] as const)("Sankey %s: expenses match cash flow and the links shown foot to them", async (mode, targetPrefix) => {
    const report = await compositeReportRepository.getSankey(householdId, { ...RANGE, userId, mode });
    const expenseLinks = report.sankey.links.filter((link) => link.target.startsWith(targetPrefix));
    expect(sorted(expenseLinks.map((link) => link.value.amount))).toEqual(["30.41", "30.42"]);
    expect(report.totals.expenses.amount).toBe("60.83");
    expect(sum(expenseLinks.map((link) => link.value.amount))).toBe(report.totals.expenses.amount);
  });

  it.each(["categoryGroup", "category"] as const)("spending breakdown by %s: the total matches cash flow and the items foot to it", async (groupBy) => {
    const report = await spendingReportRepository.getSpendingBreakdown(householdId, { ...RANGE, userId, groupBy });
    expect(sorted(report.items.map((item) => item.value.amount))).toEqual(["30.41", "30.42"]);
    expect(report.total.amount).toBe("60.83");
    expect(sum(report.items.map((item) => item.value.amount))).toBe(report.total.amount);
  });

  it("spending breakdown by merchant: the unassigned spend is one bucket equal to the total", async () => {
    const report = await spendingReportRepository.getSpendingBreakdown(householdId, { ...RANGE, userId, groupBy: "merchant" });
    expect(report.items.map((item) => [item.label, item.value.amount])).toEqual([["No merchant", "60.83"]]);
    expect(report.total.amount).toBe("60.83");
  });

  it("spending breakdown with a limit: the top item plus Other add up to the total", async () => {
    const report = await spendingReportRepository.getSpendingBreakdown(householdId, {
      ...RANGE, userId, groupBy: "category", limit: 1, includeOther: true,
    });
    expect(report.items.map((item) => item.id)).toEqual([expect.any(String), "other"]);
    expect(sorted(report.items.map((item) => item.value.amount))).toEqual(["30.41", "30.42"]);
    expect(report.total.amount).toBe("60.83");
    expect(sum(report.items.map((item) => item.value.amount))).toBe(report.total.amount);
  });

  it("over HTTP, the default breakdown (by category group) answers 200 with footed items", async () => {
    const app = express();
    app.use((req, _res, next) => {
      req.householdContext = { householdId, userId, role: "owner" } as NonNullable<typeof req.householdContext>;
      next();
    });
    app.get("/api/reports/spending/breakdown", reportsSpendingController.getSpendingBreakdown);
    const response = await request(app).get("/api/reports/spending/breakdown").query(RANGE).expect(200);
    const items: Array<{ value: { amount: string } }> = response.body.data.items;
    expect(response.body.data.total.amount).toBe("60.83");
    expect(sum(items.map((item) => item.value.amount))).toBe("60.83");
  });
});

/**
 * Codex A13: every eligible allocation counts, signed, past any cap.
 *
 * A second household (base ZMW) with three groups, one category each:
 * - October: ZMW 1000.00 income; Rent 100.00, Food 90.00, and a Returns
 *   refund of −25.00. Cash flow: expenses 165.00.
 * - November: Rent 100.00 and Returns −25.00 only (a net refund past a limit).
 * - December: one LSL 0.01 expense at 1.4000, ZMW 0.014, shown as 0.01.
 */
describe("NEW-34 report totals count every signed allocation (Codex A13) — real DB", () => {
  const householdId = randomUUID();
  const accountId = randomUUID();
  const lotiAccountId = randomUUID();
  const groupIds = { rent: randomUUID(), food: randomUUID(), returns: randomUUID() };
  const categoryIds = { rent: randomUUID(), food: randomUUID(), returns: randomUUID() };
  const rateId = randomUUID();
  let userId: string;
  const OCTOBER = { from: "2026-10-01", to: "2026-10-31" };

  beforeAll(async () => {
    const user = createTestUser({ email: `new34a-${randomUUID().slice(0, 8)}@example.test`, username: `n34a-${randomUUID().slice(0, 12)}` });
    userId = user.id;
    await db.insert(households).values({ id: householdId, name: "Signed totals HH", currency: "ZMW", timeZone: "Africa/Lusaka" });
    await db.insert(users).values({
      id: user.id, email: user.email, username: user.username, passwordHash: user.passwordHash, fullName: user.fullName, emailVerified: true,
    });
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
    await db.insert(accounts).values([
      { id: accountId, householdId, name: "Current", type: "checking", currency: "ZMW",
        initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: null },
      { id: lotiAccountId, householdId, name: "Maseru card", type: "checking", currency: "LSL",
        initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: null },
    ]);
    const keys = ["rent", "food", "returns"] as const;
    await db.insert(categoryGroups).values(keys.map((key, index) =>
      ({ id: groupIds[key], householdId, name: `Group ${key}`, type: "expenses", budgetMode: "by_category", displayOrder: index })));
    await db.insert(categories).values(keys.map((key, index) =>
      ({ id: categoryIds[key], householdId, groupId: groupIds[key], name: `Category ${key}`, displayOrder: index })));
    await db.insert(providerFxQuotes).values(providerFlowObservation({ id: rateId, fromCurrency: "LSL", rate: "1.4000", effectiveDate: "2026-12-06" }));
    const row = (date: string, type: "income" | "expense", amount: string, categoryId: string | null, account = accountId, currency = "ZMW") =>
      ({ householdId, accountId: account, type, currency, date, amount, name: `Synthetic ${type} ${date}`, categoryId, isPrivate: false, ownerUserId: null });
    await db.insert(transactions).values([
      row("2026-10-05", "income", "1000.00", null),
      row("2026-10-06", "expense", "100.00", categoryIds.rent),
      row("2026-10-07", "expense", "90.00", categoryIds.food),
      row("2026-10-08", "expense", "-25.00", categoryIds.returns),
      row("2026-11-06", "expense", "100.00", categoryIds.rent),
      row("2026-11-08", "expense", "-25.00", categoryIds.returns),
      row("2026-12-06", "expense", "0.01", categoryIds.rent, lotiAccountId, "LSL"),
    ]);
  });

  afterAll(async () => {
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.delete(providerFxQuotes).where(and(eq(providerFxQuotes.id, rateId), eq(providerFxQuotes.fromCurrency, "LSL")));
    await db.delete(categories).where(inArray(categories.id, Object.values(categoryIds)));
    await db.delete(categoryGroups).where(inArray(categoryGroups.id, Object.values(groupIds)));
    await db.delete(accounts).where(eq(accounts.householdId, householdId));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
    await db.delete(users).where(inArray(users.id, [userId]));
  });

  it("cash flow counts the refund: October expenses are 165.00", async () => {
    const report = await cashflowReportRepository.getCashflow(householdId, { ...OCTOBER, interval: "month", scope: "household", userId });
    expect(report.totals.expenses.amount).toBe("165.00");
  });

  it("Sankey past its cap: the signed remainder (Food 90.00, Returns −25.00) is one Other of 65.00, and expenses are cash flow's 165.00", async () => {
    const report = await compositeReportRepository.getSankey(householdId, {
      ...OCTOBER, userId, mode: "income_to_expense_groups", maxNodes: 1, includeSavingsNode: true,
    });
    const value = (target: string) => report.sankey.links.find((link) => link.target === target)?.value.amount;
    expect(value(`categoryGroup:${groupIds.rent}`)).toBe("100.00");
    expect(value("synthetic:other")).toBe("65.00"); // Codex B2: the whole signed remainder
    expect(report.totals.expenses.amount).toBe("165.00");
    expect(report.totals.savings.amount).toBe("835.00");
    const fromIncome = report.sankey.links.filter((link) => link.source === "synthetic:income");
    expect(sum(fromIncome.map((link) => link.value.amount))).toBe("1000.00");
    const intoSavings = report.sankey.links.filter((link) => link.target === "synthetic:savings");
    expect(sum(intoSavings.map((link) => link.value.amount))).toBe(report.totals.savings.amount);
  });

  it.each([
    ["account_to_expense_groups", "account:"],
    ["expense_groups_to_categories", "categoryGroup:"],
  ] as const)("Sankey %s past its cap: positive links, less the Refunds source, foot to cash flow's 165.00", async (mode, sourcePrefix) => {
    const report = await compositeReportRepository.getSankey(householdId, { ...OCTOBER, userId, mode, maxNodes: 1 });
    const expenseLinks = report.sankey.links.filter((link) => link.source.startsWith(sourcePrefix));
    const refundLinks = report.sankey.links.filter((link) => link.source === "synthetic:refunds");
    expect(report.totals.expenses.amount).toBe("165.00");
    expect(report.sankey.links.every((link) => !link.value.amount.startsWith("-"))).toBe(true);
    expect(zmw(sum(expenseLinks.map((link) => link.value.amount))).subtract(zmw(sum(refundLinks.map((link) => link.value.amount)))).toString())
      .toBe("165.00");
    expect(expenseLinks.some((link) => link.target === "synthetic:other")).toBe(true);
  });

  // November has no income, so the net 75.00 is a deficit: Income sends out
  // nothing and the Deficit source funds it (NEW-34, Codex 09:10Z).
  it("Sankey with savings hidden: a net refund past the cap offsets Rent, and the net 75.00 with no income comes from Deficit", async () => {
    const report = await compositeReportRepository.getSankey(householdId, {
      from: "2026-11-01", to: "2026-11-30", userId, mode: "income_to_expense_groups", maxNodes: 1, includeSavingsNode: false,
    });
    const linksFrom = (source: string) => sum(report.sankey.links.filter((link) => link.source === source).map((link) => link.value.amount));
    const intoRent = report.sankey.links.filter((link) => link.target === `categoryGroup:${groupIds.rent}`);
    expect(report.totals.income.amount).toBe("0.00");
    expect(report.totals.expenses.amount).toBe("75.00");
    expect([linksFrom("synthetic:income"), linksFrom("synthetic:deficit"), linksFrom("synthetic:other")]).toEqual(["0.00", "75.00", "25.00"]);
    expect(sum(intoRent.map((link) => link.value.amount))).toBe("100.00");
    expect(report.sankey.nodes.find((node) => node.id === "synthetic:other")?.label).toBe("Other");
  });

  it("spending breakdown by group: the refund is an item, and the total is cash flow's 165.00", async () => {
    const report = await spendingReportRepository.getSpendingBreakdown(householdId, { ...OCTOBER, userId, groupBy: "categoryGroup" });
    expect(sorted(report.items.map((item) => item.value.amount))).toEqual(["-25.00", "100.00", "90.00"]);
    expect(report.total.amount).toBe("165.00");
  });

  it("spending breakdown with a limit: a net refund past the limit is shown as Other", async () => {
    const report = await spendingReportRepository.getSpendingBreakdown(householdId, {
      from: "2026-11-01", to: "2026-11-30", userId, groupBy: "category", limit: 1, includeOther: true,
    });
    expect(report.items.map((item) => [item.id, item.value.amount])).toEqual([[categoryIds.rent, "100.00"], ["other", "-25.00"]]);
    expect(report.total.amount).toBe("75.00");
  });

  it("spending breakdown: a sole item shown as 0.01 of a 0.01 total is 100%", async () => {
    const report = await spendingReportRepository.getSpendingBreakdown(householdId, {
      from: "2026-12-01", to: "2026-12-31", userId, groupBy: "category",
    });
    expect(report.items.map((item) => [item.value.amount, item.percent])).toEqual([["0.01", 100]]);
    expect(report.total.amount).toBe("0.01");
  });
});
