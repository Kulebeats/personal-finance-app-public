import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ReportsAnnualResponse, ReportsSubcategoryBreakdownResponse } from "@shared/reports";
import { categories, categoryGroups, goalContributions, goals, householdMembers, netWorthSnapshots, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { resolvedDatedFlowFxRate } from "../../../repositories/fx/resolvedFxRate";

const from = "2026-10-20";
const through = "2026-10-21";
const to = "2026-10-22";
const previousDay = "2026-10-19";
const nextDay = "2026-10-23";
const range = { from, to };
const currency = "ZMW";
const money = (amount: string) => ({ amount, currency });
const named = (name: string) => ({ id: randomUUID(), name });
const emergency = named("Synthetic emergency contributions");
const travel = named("Synthetic travel contributions");
const privateGoal = named("Synthetic correction source must be withheld");
const payDown = named("Synthetic pay-down contributions");
const expenseGroup = named("Synthetic ordinary expenses");
const incomeGroup = named("Synthetic ordinary income");
const groceries = named("Synthetic groceries");
const payroll = named("Synthetic payroll");
const cardName = "Synthetic receiving credit card";
const loanName = "Synthetic receiving loan";
const hiddenCardName = "Synthetic hidden receiving card";

type Dimension = ReportsSubcategoryBreakdownResponse["type"];
type ReadQuery = typeof range & { scope?: "household" | "mine"; includePending?: boolean; groupId?: string; categoryId?: string };
type ReportItem = Pick<ReportsSubcategoryBreakdownResponse["items"][number], "id" | "label" | "value">;
type Tx = typeof transactions.$inferInsert;

function expectedItem({ id, name }: { id: string; name: string }, amount: string): ReportItem {
  return { id, label: name, value: money(amount) };
}

function read(actor: SignedHousehold, type: Dimension, parameters: Partial<ReadQuery> = {}) {
  return request(actor.app).get("/api/reports/spending/subcategory").set(actor.headers)
    .query({ ...range, type, scope: "household", includePending: false, ...parameters });
}

function assertBreakdown(
  response: { body: { success: boolean; data: ReportsSubcategoryBreakdownResponse } },
  type: Dimension,
  requestedRange: typeof range,
  total: string,
  items: ReportItem[],
  groupedBy?: "goal" | "liabilityAccount",
) {
  expect(response.body.success).toBe(true);
  const data = response.body.data;
  expect(data).toMatchObject({
    type, range: { ...requestedRange, currency }, total: money(total),
    ...(groupedBy ? { groupedBy } : {}),
  });
  expect(data.items.map(({ id, label, value }) => ({ id, label, value }))).toEqual(
    expect.arrayContaining(items),
  );
  expect(data.items).toHaveLength(items.length);
}

function transfer(
  actor: Pick<SignedHousehold, "householdId" | "userId">,
  source: string, destination: string, date: string, amount: string, isPending = false, rowCurrency = currency,
): Tx[] {
  const base: Tx = {
    type: "transfer", accountId: source, householdId: actor.householdId, ownerUserId: actor.userId,
    name: "Synthetic target-breakdown transfer", date, amount, currency: rowCurrency, isPending,
    transferTransactionId: randomUUID(),
  };
  return [
    { ...base, transferAccountId: destination, isTransferIn: false },
    { ...base, accountId: destination, transferAccountId: source, isTransferIn: true },
  ];
}

describe("NEW-34 signed savings and debt breakdowns use their actual activity", () => {
  let reader: SignedHousehold;
  let peer: SignedHousehold;
  let card: string;
  let loan: string;
  let hiddenCard: string;

  beforeAll(async () => {
    reader = await createSignedHousehold("new34-target-breakdown-reader", currency);
    peer = await createSignedHousehold("new34-target-breakdown-peer", currency);
    const { householdId, userId } = reader;
    await db.insert(householdMembers).values({ householdId, userId: peer.userId, role: "member" });

    const checking = await insertAccount(reader);
    card = await insertAccount(reader, { name: cardName, type: "credit", isAsset: false });
    loan = await insertAccount(reader, { name: loanName, type: "loan", isAsset: false });
    hiddenCard = await insertAccount(reader, { name: hiddenCardName, type: "credit", isAsset: false, hideTransactions: true });
    await db.insert(categoryGroups).values([
      { ...expenseGroup, householdId, type: "expenses", displayOrder: 0 },
      { ...incomeGroup, householdId, type: "income", displayOrder: 1 },
    ]);
    await db.insert(categories).values([
      { ...groceries, householdId, groupId: expenseGroup.id, displayOrder: 0 },
      { ...payroll, householdId, groupId: incomeGroup.id, displayOrder: 0 },
    ]);

    const pendingCash = randomUUID();
    const hiddenCash = randomUUID();
    const cash: Tx = {
      householdId, ownerUserId: userId, accountId: checking, type: "expense", date: through,
      name: "Synthetic ordinary transaction", amount: "18.75", currency, categoryId: groceries.id,
    };
    await db.insert(transactions).values([
      cash,
      { ...cash, accountId: card, amount: "31.20" },
      { ...cash, type: "income", categoryId: payroll.id, amount: "72.65" },
      { ...cash, id: pendingCash, amount: "17.05", isPending: true },
      { ...cash, id: hiddenCash, ownerUserId: peer.userId, date: previousDay, amount: "65.43", isPrivate: true },
      ...transfer(reader, checking, card, from, "23.45"),
      ...transfer(reader, checking, card, to, "10.05"),
      ...transfer({ householdId, userId: peer.userId }, checking, loan, through, "12.30"),
      ...transfer(reader, checking, card, through, "6.25", true),
      ...transfer(reader, checking, card, previousDay, "301.11"),
      ...transfer(reader, checking, card, nextDay, "302.22"),
      ...transfer(reader, checking, hiddenCard, through, "180.90"),
      ...transfer(reader, card, checking, through, "19.35"),
    ]);

    const goalBase = { householdId, createdBy: userId, targetAmount: "1000.00", currency, type: "save_up" as const };
    await db.insert(goals).values([
      { ...goalBase, ...emergency, currentAmount: "205.86" },
      { ...goalBase, ...travel, createdBy: peer.userId, currentAmount: "57.25" },
      { ...goalBase, ...privateGoal, currentAmount: "0.00" },
      { ...goalBase, ...payDown, type: "pay_down", debtAccountId: card, currentAmount: "100.00" },
    ]);

    const original = randomUUID();
    const privateOriginal = randomUUID();
    await db.insert(goalContributions).values([
      { id: original, goalId: emergency.id, createdBy: userId, date: previousDay, amount: "90.25", appliedDelta: "90.25" },
      { id: privateOriginal, goalId: privateGoal.id, createdBy: peer.userId, date: previousDay,
        transactionId: hiddenCash, amount: "65.43", appliedDelta: "65.43" },
      { goalId: emergency.id, createdBy: userId, date: to, amount: "125.75", appliedDelta: "125.75" },
      { goalId: emergency.id, createdBy: userId, date: nextDay, amount: "80.11", appliedDelta: "80.11" },
      { goalId: travel.id, createdBy: userId, date: from, amount: "40.20", appliedDelta: "40.20" },
      { goalId: travel.id, createdBy: userId, date: through, transactionId: pendingCash, amount: "17.05", appliedDelta: "17.05" },
      { goalId: payDown.id, createdBy: userId, date: through, amount: "99.99", appliedDelta: "99.99" },
    ]);
    // A correction has its own report date, but no direct transaction citation.
    await db.insert(goalContributions).values([
      { goalId: emergency.id, createdBy: userId, date: from, kind: "correction", correctsContributionId: original,
        amount: "-90.25", appliedDelta: "-90.25" },
      { goalId: privateGoal.id, createdBy: peer.userId, date: to, kind: "correction", correctsContributionId: privateOriginal,
        amount: "-65.43", appliedDelta: "-65.43" },
    ]);
  }, 30_000);

  afterAll(async () => {
    if (reader) await reader.cleanup();
    if (peer) await peer.cleanup();
  });

  it("groups signed save-up contributions by goal and dates reversals on the correction row", async () => {
    const type = "savingsContributions";
    const posted = await read(reader, type).expect(200);
    assertBreakdown(posted, type, range, "75.70", [
      expectedItem(emergency, "35.50"), expectedItem(travel, "40.20"),
    ], "goal");

    const firstDay = { from, to: from };
    assertBreakdown(await read(reader, type, firstDay).expect(200), type, firstDay, "-50.05", [
      expectedItem(emergency, "-90.25"), expectedItem(travel, "40.20"),
    ], "goal");

    const lastDay = { from: to, to };
    const final = await read(reader, type, lastDay).expect(200);
    assertBreakdown(final, type, lastDay, "125.75", [expectedItem(emergency, "125.75")], "goal");
    expect(final.text).not.toContain(privateGoal.id);
    expect(final.text).not.toContain(privateGoal.name);

    const withPending = await read(reader, type, { includePending: true }).expect(200);
    assertBreakdown(withPending, type, range, "92.75", [
      expectedItem(emergency, "35.50"), expectedItem(travel, "57.25"),
    ], "goal");
  });

  it("inherits original pending and report-exclusion flags for uncited corrections", async () => {
    const type = "savingsContributions";
    const originalDay = "2026-10-16";
    const correctionDay = "2026-10-17";
    const originalRange = { from: originalDay, to: originalDay };
    const correctionRange = { from: correctionDay, to: correctionDay };
    const { householdId, userId } = reader;
    const accountId = await insertAccount(reader);
    const sources = [
      { goal: named("Synthetic pending correction"), originalId: randomUUID(), transactionId: randomUUID(),
        amount: "38.72", isPending: true, isExcludedFromReports: false },
      { goal: named("Synthetic excluded correction"), originalId: randomUUID(), transactionId: randomUUID(),
        amount: "27.14", isPending: false, isExcludedFromReports: true },
    ];

    await db.insert(goals).values(sources.map(({ goal }) => ({
      ...goal, householdId, createdBy: userId, type: "save_up" as const, targetAmount: "100.00", currentAmount: "0.00", currency,
    })));
    await db.insert(transactions).values(sources.map(({ goal, transactionId, amount, isPending, isExcludedFromReports }) => ({
      id: transactionId, householdId, ownerUserId: userId, accountId, type: "expense" as const,
      name: goal.name, date: originalDay, currency, amount, isPrivate: false, isPending, isExcludedFromReports,
    })));
    await db.insert(goalContributions).values(sources.map(({ goal, originalId, transactionId, amount }) => ({
      id: originalId, goalId: goal.id, createdBy: userId, date: originalDay, transactionId, amount, appliedDelta: amount,
    })));
    await db.insert(goalContributions).values(sources.map(({ goal, originalId, amount }) => ({
      goalId: goal.id, createdBy: userId, date: correctionDay, transactionId: null,
      kind: "correction", correctsContributionId: originalId, amount: `-${amount}`, appliedDelta: `-${amount}`,
    })));

    const [{ goal: pendingGoal, amount: pendingAmount }] = sources;
    const original = await read(reader, type, { ...originalRange, includePending: true }).expect(200);
    assertBreakdown(original, type, originalRange, pendingAmount, [expectedItem(pendingGoal, pendingAmount)], "goal");

    const postedOnly = await read(reader, type, correctionRange).expect(200);
    assertBreakdown(postedOnly, type, correctionRange, "0.00", [], "goal");

    const withPending = await read(reader, type, { ...correctionRange, includePending: true }).expect(200);
    const reversal = `-${pendingAmount}`;
    assertBreakdown(withPending, type, correctionRange, reversal, [expectedItem(pendingGoal, reversal)], "goal");
  });

  it("counts only visible receiving liability legs and respects pending and date boundaries", async () => {
    const type = "debt";
    const posted = await read(reader, type).expect(200);
    assertBreakdown(posted, type, range, "45.80", [
      expectedItem({ id: card, name: cardName }, "33.50"),
      expectedItem({ id: loan, name: loanName }, "12.30"),
    ], "liabilityAccount");
    expect(posted.text).not.toContain(hiddenCard);
    expect(posted.text).not.toContain(hiddenCardName);

    const withPending = await read(reader, type, { includePending: true }).expect(200);
    assertBreakdown(withPending, type, range, "52.05", [
      expectedItem({ id: card, name: cardName }, "39.75"),
      expectedItem({ id: loan, name: loanName }, "12.30"),
    ], "liabilityAccount");
  });

  it("uses goal creator and repayment transaction owner for mine scope", async () => {
    const mine = { scope: "mine" } as const;
    const savings = await read(reader, "savingsContributions", mine).expect(200);
    assertBreakdown(savings, "savingsContributions", range, "35.50", [expectedItem(emergency, "35.50")], "goal");
    const debt = await read(reader, "debt", mine).expect(200);
    assertBreakdown(debt, "debt", range, "33.50", [expectedItem({ id: card, name: cardName }, "33.50")], "liabilityAccount");
  });

  it("withholds unpriced eligible foreign activity and recovers both dimensions with a dated quote", async () => {
    const fxDay = "2026-10-26";
    const fxRange = { from: fxDay, to: fxDay };
    const foreignCurrency = "XTS";
    const { householdId, userId } = reader;
    const { rows } = await db.execute<{ rate: string | null }>(sql`
      SELECT ${resolvedDatedFlowFxRate(householdId, sql`${foreignCurrency}::text`,
        currency, sql`${fxDay}::date`)} AS rate
    `);
    expect(rows).toEqual([{ rate: null }]);

    const goal = named("Synthetic foreign savings goal");
    const liabilityName = "Synthetic foreign receiving card";
    const checking = await insertAccount(reader, { currency: foreignCurrency });
    const liabilityId = await insertAccount(reader, {
      name: liabilityName, type: "credit", isAsset: false, currency: foreignCurrency,
    });
    await db.insert(goals).values({
      ...goal, householdId, createdBy: userId, type: "save_up", targetAmount: "100.00",
      currentAmount: "7.62", currency: foreignCurrency,
    });
    await db.insert(goalContributions).values({
      goalId: goal.id, createdBy: userId, date: fxDay, amount: "7.62", appliedDelta: "7.62",
    });
    await db.insert(transactions).values(transfer(reader, checking, liabilityId, fxDay, "4.40", false, foreignCurrency));

    for (const type of ["savingsContributions", "debt"] as const) {
      const unavailable = await read(reader, type, fxRange).expect(422);
      expect(unavailable.body).toMatchObject({
        success: false, error: { code: "MISSING_FX_RATE", details: { from: foreignCurrency, to: currency, date: fxDay } },
      });
      expect(unavailable.body).not.toHaveProperty("data");
    }

    await request(reader.app).post("/api/investments/fx-rates").set(reader.headers).send({
      fromCurrency: foreignCurrency, toCurrency: currency, rate: "2.50", date: fxDay, validThrough: fxDay,
    }).expect(201);
    const savings = await read(reader, "savingsContributions", fxRange).expect(200);
    assertBreakdown(savings, "savingsContributions", fxRange, "19.05", [expectedItem(goal, "19.05")], "goal");
    const debt = await read(reader, "debt", fxRange).expect(200);
    assertBreakdown(debt, "debt", fxRange, "11.00", [expectedItem({ id: liabilityId, name: liabilityName }, "11.00")], "liabilityAccount");
  });

  it("preserves ordinary income and expense with their supported category filters", async () => {
    const expense = await read(reader, "expense", { groupId: expenseGroup.id, categoryId: groceries.id }).expect(200);
    assertBreakdown(expense, "expense", range, "49.95", [expectedItem(groceries, "49.95")]);
    const income = await read(reader, "income", { groupId: incomeGroup.id, categoryId: payroll.id }).expect(200);
    assertBreakdown(income, "income", range, "72.65", [expectedItem(payroll, "72.65")]);
  });

  it.each(["savingsContributions", "debt"] as const)("rejects category dimensions for %s", async type => {
    const invalidFilters = [{ groupId: expenseGroup.id }, { categoryId: groceries.id }];
    for (const filters of invalidFilters) {
      const result = await read(reader, type, filters).expect(400);
      expect(result.body).toMatchObject({ success: false, error: expect.objectContaining({ code: expect.any(String) }) });
      expect(result.body).not.toHaveProperty("data");
    }
  });
});

it("foots repayment details to the annual total by rounding each calendar month once", async () => {
  const actor = await createSignedHousehold("new34-repayment-monthly-cents", currency);
  const year = 2024;
  const yearRange = { from: "2024-01-01", to: "2024-12-31" };
  const march = { from: "2024-03-01", to: "2024-03-31" };
  const marchDay = "2024-03-15";
  const aprilDay = "2024-04-16";
  const nativeCurrency = "XTS";
  try {
    const source = await insertAccount(actor, { currency: nativeCurrency });
    const receiving = { type: "credit", isAsset: false, currency: nativeCurrency } as const;
    const receivingNames = ["Synthetic repayment card A", "Synthetic repayment card B"];
    const cards: Array<{ id: string; name: string }> = [];
    for (const name of receivingNames) {
      cards.push({ id: await insertAccount(actor, { ...receiving, name }), name });
    }
    const [first, second] = cards.sort((a, b) => a.id.localeCompare(b.id));

    for (const quote of [{ date: marchDay, rate: "1.006" }, { date: aprilDay, rate: "0.503" }]) {
      await request(actor.app).post("/api/investments/fx-rates").set(actor.headers).send({
        ...quote, fromCurrency: nativeCurrency, toCurrency: currency, validThrough: quote.date,
      }).expect(201);
    }
    await db.insert(transactions).values([
      // Each March receiving leg converts to 0.503. The monthly 1.006 rounds to 1.01.
      ...transfer(actor, source, first.id, marchDay, "0.50", false, nativeCurrency),
      ...transfer(actor, source, second.id, marchDay, "0.50", false, nativeCurrency),
      // A different one-day quote gives April the same 1.006.
      ...transfer(actor, source, first.id, aprilDay, "2.00", false, nativeCurrency),
    ]);

    // The annual endpoint can use a historical base-currency capture without requiring today's FX.
    await db.insert(netWorthSnapshots).values({
      householdId: actor.householdId, date: yearRange.to, currency,
      totalAssets: "0.00", totalLiabilities: "0.00", netWorth: "0.00",
    });
    const response = await request(actor.app).get("/api/reports/annual").set(actor.headers)
      .query({ year, scope: "household", includePending: false, includeTransfers: false }).expect(200);
    expect(response.body.success).toBe(true);
    const annual = response.body.data as ReportsAnnualResponse;
    expect(annual.year).toBe(year);
    expect(annual.baseCurrency).toBe(currency);
    expect(annual.monthly).toHaveLength(12);
    expect(annual.monthly.filter(({ debtPaid }) => debtPaid.amount !== "0.00")
      .map(({ periodStart, debtPaid }) => ({ periodStart, debtPaid }))).toEqual([
      { periodStart: march.from, debtPaid: money("1.01") },
      { periodStart: "2024-04-01", debtPaid: money("1.01") },
    ]);
    expect(annual.totals).toMatchObject({ debtPaid: money("2.02"), expenses: money("0.00") });

    const marchDetails = await read(actor, "debt", march).expect(200);
    // The equal March residues assign the extra cent to the lower receiving account UUID.
    assertBreakdown(marchDetails, "debt", march, "1.01", [
      expectedItem(first, "0.51"), expectedItem(second, "0.50"),
    ], "liabilityAccount");

    const details = await read(actor, "debt", yearRange).expect(200);
    assertBreakdown(details, "debt", yearRange, "2.02", [
      expectedItem(first, "1.52"), expectedItem(second, "0.50"),
    ], "liabilityAccount");
    expect(details.body.data.total).toEqual(annual.totals.debtPaid);
    expect(details.body.data.items.map(({ id }: ReportItem) => id)).toEqual([first.id, second.id]);
  } finally {
    await actor.cleanup();
  }
});

it("preserves sub-cent precision when a monthly repayment total has a large base-currency leg", async () => {
  const actor = await createSignedHousehold("new34-repayment-precision", currency);
  const year = 2024;
  const month = { from: "2024-05-01", to: "2024-05-31" };
  const date = "2024-05-15";
  const nativeCurrency = "XTS";
  const largeAmount = "1000000000000.00";
  const [baseId, firstForeignId, secondForeignId] = [randomUUID(), randomUUID(), randomUUID()].sort();
  const base = { id: baseId, name: "Synthetic large ZMW repayment card", currency };
  const foreignCards = [
    { id: firstForeignId, name: "Synthetic first fractional repayment card", currency: nativeCurrency },
    { id: secondForeignId, name: "Synthetic second fractional repayment card", currency: nativeCurrency },
  ];
  try {
    const baseSource = await insertAccount(actor);
    const foreignSource = await insertAccount(actor, { currency: nativeCurrency });
    for (const card of [base, ...foreignCards]) {
      await insertAccount(actor, { ...card, type: "credit", isAsset: false });
    }

    await request(actor.app).post("/api/investments/fx-rates").set(actor.headers).send({
      fromCurrency: nativeCurrency, toCurrency: currency, rate: "0.00249996", date, validThrough: date,
    }).expect(201);
    await db.insert(transactions).values([
      ...transfer(actor, baseSource, base.id, date, largeAmount),
      ...foreignCards.flatMap(card => transfer(actor, foreignSource, card.id, date, "1.00", false, nativeCurrency)),
    ]);

    // Keep annual net worth on a stored base-currency value without pricing today's foreign accounts.
    await db.insert(netWorthSnapshots).values({
      householdId: actor.householdId, date: "2024-12-31", currency,
      totalAssets: "0.00", totalLiabilities: "0.00", netWorth: "0.00",
    });
    const response = await request(actor.app).get("/api/reports/annual").set(actor.headers)
      .query({ year, scope: "household", includePending: false, includeTransfers: false }).expect(200);
    expect(response.body.success).toBe(true);
    const annual = response.body.data as ReportsAnnualResponse;
    const annualMonth = annual.monthly.find(({ periodStart }) => periodStart === month.from);
    expect(annualMonth?.debtPaid).toEqual(money(largeAmount));
    expect(annual.totals.debtPaid).toEqual(money(largeAmount));

    // The two foreign legs add 0.00499992 before rounding. They cannot create a displayed cent.
    const details = await read(actor, "debt", month).expect(200);
    assertBreakdown(details, "debt", month, largeAmount, [
      expectedItem(base, largeAmount),
      ...foreignCards.map(card => expectedItem(card, "0.00")),
    ], "liabilityAccount");
    expect(details.body.data.total).toEqual(annualMonth?.debtPaid);
    expect(details.body.data.items.map(({ id }: ReportItem) => id)).toEqual([baseId, firstForeignId, secondForeignId]);
  } finally {
    await actor.cleanup();
  }
});
