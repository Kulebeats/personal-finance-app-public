import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import {
  accounts, fxRates, holdings, householdFxRateOverrides, householdSecurityPriceOverrides, households,
  netWorthSnapshots, pensionHoldings, goals, providerFxQuotes, securities, type Goal,
} from "@shared/schema";
import { hashPassword } from "../../auth";
import { getTestApp } from "../../__tests__/fixtures";
import { createFXRateRepository, createFXRateService, setGlobalFXService } from "../../core/calculations";
import { readLatestFxRates } from "../../core/calculations/currency/latest-rates-query";
import { db } from "../../db";
import { snapshotWorker } from "../../jobs/snapshotWorker";
import { readHouseholdInventory } from "../../modules/settings/settings.privacy-export.sections";
import { calculateHoldingsValue } from "../../services/goal/assignment.calculations";
import { goalAccountAssignmentService } from "../../services/goal/assignment.service";
import { recalculateGoalBalance } from "../../services/goal/assignment.sync";
import { GoalBaseService } from "../../services/goal/GoalBaseService";
import * as goalTotals from "../../services/goal/goalSummaryTotals";
import { calendarClock } from "../../services/householdCalendarToday";
import { portfolioValuationService } from "../../services/PortfolioValuationService";
import {
  cleanPriceFixture, createPriceFixture, password, seedPriceFixture, signed, type PriceFixture,
} from "./completion-c3-06.price-confirmation.fixture";

// NEW-15: a household's own prices and rates count by the household's calendar
// date; provider rows keep the UTC date they are published under. At both
// instants below it is 10 June in UTC. ISK keeps shared rows away from other suites.
const FOREIGN = "ISK";
const UTC_DAY = "1994-06-10";
const cases = [
  { zone: "Africa/Lusaka", instant: "1994-06-10T23:00:00Z", ownDay: "1994-06-11", lastDayOfFirst: "1994-06-10", firstDayOfSecond: "1994-06-11", second: true },
  { zone: "America/Los_Angeles", instant: "1994-06-10T03:00:00Z", ownDay: "1994-06-09", lastDayOfFirst: "1994-06-09", firstDayOfSecond: "1994-06-10", second: false },
] as const;
type Case = (typeof cases)[number];
const [lusaka, losAngeles] = cases;
/** Which of the two neighbouring periods covers the household's own day. */
const chosen = <T>(row: Case, first: T, second: T): T => (row.second ? second : first);

class GoalHoldingsProbe extends GoalBaseService {
  value(goal: Goal) { return this.calculateHoldingsValue(goal); }
}

let app: Awaited<ReturnType<typeof getTestApp>>;
let passwordHash: string;
let fixture: PriceFixture;
const quoteIds: string[] = [];
const sharedRateIds: string[] = [];

const home = (path: string) => signed(app, fixture, "home", "get", path);
const setZone = (timeZone: string | null) =>
  db.update(households).set({ timeZone }).where(eq(households.id, fixture.homeHouseholdId));

async function at(row: Case) {
  await setZone(row.zone);
  vi.spyOn(calendarClock, "now").mockReturnValue(new Date(row.instant));
}

/** Two periods that meet at the household's midnight: 3.00 then 7.00. */
async function ownPrices(row: Case, currency = "ZMW") {
  const base = { householdId: fixture.homeHouseholdId, securityId: fixture.referenceSecurityId, actorUserId: fixture.home.id, currency };
  await db.insert(householdSecurityPriceOverrides).values([
    { ...base, price: "3.0000", effectiveDate: "1994-06-01", validThrough: row.lastDayOfFirst },
    { ...base, price: "7.0000", effectiveDate: row.firstDayOfSecond, validThrough: "1994-06-20" },
  ]);
}

/** Two periods that meet at the household's midnight: 20 then 30. */
async function ownRates(row: Case) {
  const base = { householdId: fixture.homeHouseholdId, actorUserId: fixture.home.id, fromCurrency: FOREIGN, toCurrency: "ZMW" };
  await db.insert(householdFxRateOverrides).values([
    { ...base, rate: "20", effectiveDate: "1994-06-01", validThrough: row.lastDayOfFirst },
    { ...base, rate: "30", effectiveDate: row.firstDayOfSecond, validThrough: "1994-06-20" },
  ]);
}

/** Shared provider rows; only these are removed afterwards. */
async function sharedRates(...rows: [date: string, rate: string][]) {
  const saved = await db.insert(fxRates).values(rows.map(([date, rate]) =>
    ({ fromCurrency: FOREIGN, toCurrency: "ZMW", date, rate, source: "yahoo_finance" }))).returning({ id: fxRates.id });
  sharedRateIds.push(...saved.map(row => row.id));
}

const makeInstrumentForeign = () =>
  db.update(securities).set({ currency: FOREIGN }).where(eq(securities.id, fixture.referenceSecurityId));

async function summary() {
  return (await home("/api/accounts/summary").expect(200)).body.data;
}

const goalServiceValue = async () => (await new GoalHoldingsProbe().value({ id: randomUUID(), householdId: fixture.homeHouseholdId,
  linkedAccountId: fixture.homeAccountId, currency: "ZMW" } as unknown as Goal)).amount.toFixed(2);
const goalReaders = async () => [
  (await calculateHoldingsValue([fixture.homeAccountId], "ZMW", fixture.homeHouseholdId, db)).amount.toFixed(2),
  await goalServiceValue(),
];

describe("NEW-15 current values use the household's own day for its own prices and rates", () => {
  beforeAll(async () => {
    app = await getTestApp();
    passwordHash = await hashPassword(password);
    setGlobalFXService(createFXRateService(createFXRateRepository(db, fxRates)));
  }, 30_000);

  beforeEach(async () => {
    fixture = createPriceFixture();
    await seedPriceFixture(fixture, app, passwordHash);
    await db.update(accounts).set({ balance: "0.00" }).where(eq(accounts.id, fixture.homeAccountId));
    // Ten units at the shared reference price of 2.00.
    await db.insert(holdings).values({ householdId: fixture.homeHouseholdId, accountId: fixture.homeAccountId,
      securityId: fixture.referenceSecurityId, quantity: "10", costBasis: "10.00" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    if (!fixture) return;
    for (const id of quoteIds.splice(0)) await db.delete(providerFxQuotes).where(eq(providerFxQuotes.id, id));
    if (sharedRateIds.length) await db.delete(fxRates).where(inArray(fxRates.id, sharedRateIds.splice(0)));
    await db.delete(goals).where(eq(goals.householdId, fixture.homeHouseholdId));
    await db.delete(pensionHoldings).where(eq(pensionHoldings.householdId, fixture.homeHouseholdId));
    await db.delete(householdFxRateOverrides).where(eq(householdFxRateOverrides.householdId, fixture.homeHouseholdId));
    await db.delete(householdSecurityPriceOverrides).where(eq(householdSecurityPriceOverrides.householdId, fixture.homeHouseholdId));
    await cleanPriceFixture(fixture);
  });

  it.each(cases)("prices every current view by the $zone day", async row => {
    await ownPrices(row);
    await at(row);
    const price = chosen(row, "3.0000", "7.0000"), value = chosen(row, "30.00", "70.00");

    expect(await summary()).toMatchObject({ netWorth: Number.parseInt(value, 10), valuationDate: row.ownDay });
    const holding = (await home("/api/investments/holdings").query({ currency: "ZMW" }).expect(200)).body.data[0];
    expect(holding.currentValue).toEqual({ amount: value, currency: "ZMW" });
    const portfolio = await home("/api/investments/portfolio").query({ currency: "ZMW" }).expect(200);
    expect(JSON.stringify(portfolio.body.data)).toContain(`"${value}"`);
    const security = await home(`/api/investments/securities/${fixture.referenceSecurityId}`).expect(200);
    expect(security.body.data.currentPrice).toBe(price);
    expect(await goalReaders()).toEqual([value, value]);
    const { inventory } = await db.transaction(tx => readHouseholdInventory(tx,
      { householdId: fixture.homeHouseholdId, userId: fixture.home.id, role: "owner" }));
    expect(JSON.stringify(inventory.holdings)).toContain(price);
  });

  it.each(cases)("converts with the household's own rate for the $zone day", async row => {
    await makeInstrumentForeign();
    await ownRates(row);
    await at(row);
    const value = chosen(row, "400.00", "600.00"), rate = chosen(row, 20, 30);

    expect(await summary()).toMatchObject({ netWorth: Number.parseInt(value, 10) });
    const holding = (await home("/api/investments/holdings").query({ currency: "ZMW" }).expect(200)).body.data[0];
    expect(holding.fxRateUsed).toBe(rate);
    expect(await goalReaders()).toEqual([value, value]);
  });

  it.each(cases)("keeps provider rates on the UTC day for a household in $zone", async row => {
    await makeInstrumentForeign();
    await at(row);
    const id = randomUUID();
    quoteIds.push(id);
    await db.insert(providerFxQuotes).values({ id, fromCurrency: FOREIGN, toCurrency: "ZMW", provider: "yahoo_finance",
      quotedAt: new Date(`${UTC_DAY}T02:00:00Z`), effectiveDate: UTC_DAY, validThrough: UTC_DAY, rate: "5" });
    await sharedRates(["1994-06-09", "4"], [UTC_DAY, "5"], ["1994-06-11", "9"]);

    expect(await summary()).toMatchObject({ netWorth: 100, valuationDate: row.ownDay });
    expect(await goalReaders()).toEqual(["100.00", "100.00"]);
  });

  it("rebuilds the account total when the household's zone changes while it is being valued", async () => {
    await ownPrices(lusaka);
    await at(losAngeles);
    vi.mocked(calendarClock.now).mockReturnValue(new Date(lusaka.instant));
    const calculate = portfolioValuationService.getHouseholdInvestmentValue.bind(portfolioValuationService);
    const valuation = vi.spyOn(portfolioValuationService, "getHouseholdInvestmentValue").mockImplementationOnce(async (...args) => {
      const result = await calculate(...args);
      await setZone(lusaka.zone);
      return result;
    });

    // In Los Angeles it is still 10 June (3.00); in Lusaka it is 11 June (7.00).
    expect(await summary()).toMatchObject({ netWorth: 70, valuationDate: "1994-06-11" });
    expect(valuation).toHaveBeenCalledTimes(2);
  });

  it("refuses a portfolio whose household day changed while it was being valued", async () => {
    await at(lusaka);
    const calculate = portfolioValuationService.getHouseholdInvestmentValue.bind(portfolioValuationService);
    vi.spyOn(portfolioValuationService, "getHouseholdInvestmentValue").mockImplementationOnce(async (...args) => {
      const result = await calculate(...args);
      await setZone(losAngeles.zone);
      return result;
    });
    await home("/api/investments/portfolio").query({ currency: "ZMW" }).expect(409);
  });

  it("uses one day's shared rates for a whole portfolio when UTC midnight passes during it", async () => {
    await makeInstrumentForeign();
    const pensionAccount = randomUUID();
    await db.insert(accounts).values({ id: pensionAccount, householdId: fixture.homeHouseholdId, name: "NEW-15 pension",
      type: "investment", currency: FOREIGN, initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: fixture.home.id });
    await db.insert(pensionHoldings).values({ householdId: fixture.homeHouseholdId, accountId: pensionAccount,
      providerName: "Synthetic NEW-15 pension", pensionType: "private", currentBalance: "20" });
    await sharedRates([UTC_DAY, "5"], ["1994-06-11", "9"]);
    await setZone(lusaka.zone);
    // Both instants are 11 June in Lusaka; only the UTC date changes between them.
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("1994-06-10T23:59:59Z"));
    const pension = portfolioValuationService.getPensionValue.bind(portfolioValuationService);
    vi.spyOn(portfolioValuationService, "getPensionValue").mockImplementationOnce((...args) => {
      clock.mockReturnValue(new Date("1994-06-11T00:00:00Z"));
      return pension(...args);
    });

    // 20 ISK of holdings and 20 ISK of pension, both at the shared 5; never 5 and 9.
    const portfolio = await home("/api/investments/portfolio").query({ currency: "ZMW" }).expect(200);
    expect(portfolio.body.data).toMatchObject({
      totalValue: { amount: "100.00" }, pensionValue: { amount: "100.00" }, totalIncludingAlternatives: { amount: "200.00" },
    });
  });

  it("reads a goal's prices and rates from one day when the household's midnight passes between them", async () => {
    await makeInstrumentForeign();
    await ownPrices(lusaka, FOREIGN);
    await ownRates(lusaka);
    await setZone(lusaka.zone);
    const clock = vi.spyOn(calendarClock, "now");
    // 23:59:59 on 10 June in Lusaka, then midnight. Ten units at 3.00 and a rate of 20; never 3.00 at 30.
    const passMidnight = () => clock.mockReset()
      .mockReturnValueOnce(new Date("1994-06-10T21:59:59Z")).mockReturnValue(new Date("1994-06-10T22:00:00Z"));

    passMidnight();
    expect((await calculateHoldingsValue([fixture.homeAccountId], "ZMW", fixture.homeHouseholdId, db)).amount.toFixed(2)).toBe("600.00");
    passMidnight();
    expect(await goalServiceValue()).toBe("600.00");
  });

  it("totals the goals at the day they were valued on when the household's midnight passes in between", async () => {
    // A goal kept in ISK: ten units at 3.00 on 10 June (rate 20), 7.00 on 11 June (rate 30).
    await makeInstrumentForeign();
    await ownPrices(lusaka, FOREIGN);
    await ownRates(lusaka);
    await setZone(lusaka.zone);
    await db.insert(goals).values({ householdId: fixture.homeHouseholdId, createdBy: fixture.home.id, name: "NEW-15 goal",
      type: "investment", progressSource: "holdings", linkedAccountId: fixture.homeAccountId, currency: FOREIGN, targetAmount: "1000.00" });
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("1994-06-10T21:59:59Z"));
    const total = goalTotals.householdGoalTotals;
    const totals = vi.spyOn(goalTotals, "householdGoalTotals").mockImplementationOnce((...args) => {
      clock.mockReturnValue(new Date("1994-06-10T22:00:00Z"));
      return total(...args);
    });

    // 30 ISK at 20; never 30 ISK at 30.
    const summary = await home("/api/goals/summary").expect(200);
    expect(totals).toHaveBeenCalledOnce();
    expect(summary.body.data.investment).toMatchObject({ total: 1, totalSaved: { amount: "600.00", currency: "ZMW" }, excludedCount: 0 });
  });

  it("saves a goal's value and forecast for one day when the household's midnight passes during the write", async () => {
    await ownPrices(lusaka);
    await setZone(lusaka.zone);
    const { homeHouseholdId: householdId, homeAccountId: accountId } = fixture;
    const [goal] = await db.insert(goals).values({ householdId, createdBy: fixture.home.id, name: "NEW-15 saved forecast", type: "investment",
      progressSource: "holdings", linkedAccountId: accountId, currency: "ZMW", targetAmount: "1000.00", targetDate: "1994-08-10" }).returning();
    const otherAccountId = randomUUID();
    await db.insert(accounts).values({ id: otherAccountId, householdId, name: "NEW-15 empty brokerage", type: "investment",
      currency: "ZMW", initialBalance: "0.00", balance: "0.00", isPrivate: false, ownerUserId: fixture.home.id });
    const assign = (id: string) => goalAccountAssignmentService.assignAccount(goal.id, householdId, fixture.home.id,
      { accountId: id, assignmentType: "full_balance", autoUpdate: true });
    const clock = vi.spyOn(calendarClock, "now");
    const writes: [string, () => Promise<unknown>][] = [
      ["sync", () => recalculateGoalBalance(goal.id, "new15_test")],
      ["assign", () => assign(accountId)],
      ["assign another", () => assign(otherAccountId)],
      ["remove", () => goalAccountAssignmentService.removeAssignment(goal.id, otherAccountId, householdId, fixture.home.id)],
    ];

    for (const [name, write] of writes) {
      await db.update(goals).set({ currentAmount: "0.00", monthlyProjection: null }).where(eq(goals.id, goal.id));
      clock.mockReset().mockReturnValueOnce(new Date("1994-06-10T21:59:59Z")).mockReturnValue(new Date("1994-06-10T22:00:00Z"));
      await write();
      const [saved] = await db.select({ amount: goals.currentAmount, monthly: goals.monthlyProjection }).from(goals).where(eq(goals.id, goal.id));
      // 10 June: worth 30.00, 970.00 left over two months. 11 June: 70.00, 930.00 in one. Never 970.00 in one.
      expect(saved, name).toEqual({ amount: "30.00", monthly: "485.00" });
    }
  });

  it("leaves a saved snapshot on its own UTC date", async () => {
    await makeInstrumentForeign();
    await ownPrices(lusaka, FOREIGN);
    await ownRates(lusaka);
    await sharedRates(["1994-06-01", "4"]);
    await at(lusaka);

    const rates = await readLatestFxRates(db, fxRates, [FOREIGN], "ZMW", fixture.homeHouseholdId,
      { ownDate: UTC_DAY, utcDate: UTC_DAY });
    expect(rates.get(FOREIGN)).toBe(20);
    // The worker saves under the database's UTC date, when no 1994 price or rate applies:
    // ten units at the shared 2.00, converted at the shared 4.
    expect(await snapshotWorker.processHousehold(fixture.homeHouseholdId)).toBe(true);
    const saved = await db.select({ netWorth: netWorthSnapshots.netWorth }).from(netWorthSnapshots)
      .where(eq(netWorthSnapshots.householdId, fixture.homeHouseholdId));
    expect(saved).toEqual([{ netWorth: "80.00" }]);
  });

  it("asks for a supported zone on current values but never blocks a personal export", async () => {
    await setZone("Not/AZone");
    const refused = await home("/api/investments/holdings").query({ currency: "ZMW" }).expect(422);
    expect(refused.body.error.code).toBe("HOUSEHOLD_CALENDAR_UNAVAILABLE");
    const { inventory } = await db.transaction(tx => readHouseholdInventory(tx,
      { householdId: fixture.homeHouseholdId, userId: fixture.home.id, role: "owner" }));
    expect(inventory.holdings).toHaveLength(1);
  });
});
