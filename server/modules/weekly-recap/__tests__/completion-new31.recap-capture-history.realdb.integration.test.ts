import request from "supertest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  accounts, households, netWorthSnapshots, providerFxQuotes, transactions, userDisplaySettings, weeklyRecapPeriodCaptures,
} from "@shared/schema";
import type { WeeklyRecapHistoryData } from "@shared/weekly-recap";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { seedLegacyCashCapture } from "../../../testing/fixtures/legacy-cash-capture";
import * as visibility from "../../reports/reportExportVisibility";
import * as captureWriter from "../recap-period-capture.writer";

describe("NEW-31 signed v1 recap history", () => {
  let reader: SignedHousehold;
  let foreign: SignedHousehold;
  let retry: SignedHousehold;
  const captures = weeklyRecapPeriodCaptures;
  const readCaptures = () => db.select().from(captures)
    .where(eq(captures.householdId, reader.householdId)).orderBy(captures.periodStart, captures.recipientUserId);
  const history = async (): Promise<WeeklyRecapHistoryData["history"]> =>
    (await request(reader.app).get("/api/weekly-recap/history").set(reader.headers).expect(200)).body.data.history;
  const generate = (weekStart: string) => request(reader.app).post("/api/weekly-recap/generate")
    .set(reader.headers).send({ weekOf: weekStart }).expect(200);
  const missing = { spending: null, spendingMoney: null, spendingUnavailableReason: "FINANCIAL_DATA_UNAVAILABLE" };

  beforeAll(async () => {
    reader = await createSignedHousehold("new31-history", "ZMW");
    foreign = await createSignedHousehold("new31-history-foreign", "ZMW");
    retry = await createSignedHousehold("new31-history-retry", "ZMW");
  }, 30_000);
  afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });
  afterAll(async () => {
    if (reader) await reader.cleanup(undefined, true);
    if (foreign) await foreign.cleanup(undefined, true);
    if (retry) await retry.cleanup(undefined, true);
  });

  it("fills spending that lacked a rate once a later attempt succeeds, then keeps it", async () => {
    const read = async (): Promise<WeeklyRecapHistoryData["history"]> =>
      (await request(retry.app).get("/api/weekly-recap/history").set(retry.headers).expect(200)).body.data.history;
    const attempt = (weekOf: string) => request(retry.app).post("/api/weekly-recap/generate").set(retry.headers).send({ weekOf });
    const stored = () => db.select().from(captures).where(eq(captures.householdId, retry.householdId));
    const [, { weekStart, weekEnd }, earlier, changed] = await read();
    const summary = async (week = weekStart) => (await read()).find(item => item.weekStart === week)?.summary;
    const accountId = await insertAccount(retry);
    const foreignExpense = (date: string) => db.insert(transactions).values({
      householdId: retry.householdId, accountId, ownerUserId: retry.userId,
      name: "Synthetic foreign expense", date, amount: "10.00", currency: "QZH", type: "expense",
    }).returning({ id: transactions.id });
    const [posting] = await foreignExpense(weekStart);
    await seedLegacyCashCapture(retry.householdId, weekEnd, { accountId, balance: "100.00" });
    const worth = { asOf: weekEnd, currentMoney: { amount: "100.00", currency: "ZMW" } };

    await attempt(weekStart).expect(422);
    expect(await summary()).toMatchObject({ ...missing, netWorth: worth });
    const failed = await stored();
    await attempt(weekStart).expect(422);
    expect(await stored()).toEqual(failed);

    const quoteIds: string[] = [];
    const quote = async (date: string, toCurrency = "ZMW", rate = "2.5") => {
      const [row] = await db.insert(providerFxQuotes).values({ fromCurrency: "QZH", toCurrency, rate,
        provider: "yahoo_finance", quotedAt: new Date(`${date}T00:00:00Z`), effectiveDate: date, validThrough: date,
      }).returning({ id: providerFxQuotes.id });
      quoteIds.push(row.id);
    };
    try {
      await quote(weekStart);
      // The net worth already captured stays, even though its snapshot has been replaced since.
      await seedLegacyCashCapture(retry.householdId, weekEnd, { accountId, balance: "300.00" });
      const generated = await attempt(weekStart).expect(200);
      expect(generated.body.data.spending.totalMoney).toEqual({ amount: "25.00", currency: "ZMW" });
      const filled = { spending: 25, spendingMoney: { amount: "25.00", currency: "ZMW" }, netWorth: worth };
      expect(await summary()).toMatchObject(filled);

      const baseline = await stored();
      // Only the spending section changed: the row keeps its currency, its time and its net worth.
      expect(baseline).toEqual([{ ...failed[0], sections: { ...failed[0].sections, spending: {
        status: "available", facts: expect.objectContaining({ totalMoney: { amount: "25.00", currency: "ZMW" } }),
        provenance: { sources: [{ transactionId: posting.id, accountId }], capturedAt: expect.any(String) },
      } } }]);
      await db.update(transactions).set({ amount: "40.00" }).where(eq(transactions.id, posting.id));
      await attempt(weekStart).expect(200);
      expect(await stored()).toEqual(baseline);
      expect(await summary()).toMatchObject(filled);

      // The rate commits after the week is saved without it and before the live read.
      await foreignExpense(earlier.weekStart);
      const save = captureWriter.captureRecapPeriod;
      const saving = vi.spyOn(captureWriter, "captureRecapPeriod").mockImplementationOnce(async (...args) => {
        const lacksSpending = await save(...args);
        expect(await summary(earlier.weekStart)).toMatchObject(missing);
        await quote(earlier.weekStart);
        return lacksSpending;
      });
      await attempt(earlier.weekStart).expect(200);
      expect(saving).toHaveBeenCalledTimes(2);
      expect(await summary(earlier.weekStart)).toMatchObject({ spending: 25, spendingMoney: { amount: "25.00", currency: "ZMW" } });
      expect(await summary()).toMatchObject(filled);

      // A new household currency governs live figures. The saved week is filled in the currency it was saved in.
      await foreignExpense(changed.weekStart);
      await attempt(changed.weekStart).expect(422);
      await db.update(households).set({ currency: "ZAR" }).where(eq(households.id, retry.householdId));
      await quote(changed.weekStart);
      await quote(changed.weekStart, "ZAR", "3");
      const live = await attempt(changed.weekStart).expect(200);
      expect(live.body.data.spending.totalMoney).toEqual({ amount: "30.00", currency: "ZAR" });
      expect(await summary(changed.weekStart)).toMatchObject({ spending: 25, spendingMoney: { amount: "25.00", currency: "ZMW" } });
    } finally {
      await db.delete(providerFxQuotes).where(inArray(providerFxQuotes.id, quoteIds));
    }
  }, 30_000);

  it("freezes captured amounts and exact periods, and withholds only the revoked section", async () => {
    vi.useFakeTimers({ now: new Date(), toFake: ["Date"] });
    const [, week, empty, absent] = await history();
    expect(week.summary).toMatchObject(missing);
    const expenseAccount = await insertAccount(reader);
    const worthAccount = await insertAccount(reader);
    const [posting] = await db.insert(transactions).values({
      householdId: reader.householdId, accountId: expenseAccount, ownerUserId: reader.userId,
      name: "Synthetic captured expense", date: week.weekStart, amount: "12.50", currency: "ZMW", type: "expense",
    }).returning({ id: transactions.id });
    await seedLegacyCashCapture(reader.householdId, week.weekEnd, { accountId: worthAccount, balance: "100.00" });
    const [snapshot] = await db.select().from(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, reader.householdId));

    await generate(week.weekStart);
    await generate(empty.weekStart);
    const [emptyCapture, capture] = await readCaptures();
    expect(capture).toMatchObject({
      householdId: reader.householdId, recipientUserId: reader.userId,
      periodStart: week.weekStart, periodEnd: week.weekEnd, version: 1, reportingCurrency: "ZMW",
      sections: {
        spending: { facts: { totalMoney: { amount: "12.50", currency: "ZMW" } },
          provenance: { sources: [{ transactionId: posting.id, accountId: expenseAccount }] } },
        netWorth: { facts: { asOf: week.weekEnd, currentMoney: { amount: "100.00", currency: "ZMW" } },
          provenance: { sources: [{ snapshotId: snapshot.id, accountIds: [worthAccount] }] } },
      },
    });
    expect(emptyCapture.sections.spending).toMatchObject({ facts: { totalMoney: { amount: "0.00", currency: "ZMW" } } });
    const decoy = { ...capture, periodStart: absent.weekStart, periodEnd: absent.weekEnd };
    await db.insert(captures).values([
      { ...decoy, recipientUserId: foreign.userId },
      { ...decoy, householdId: foreign.householdId },
    ]);
    const baseline = await readCaptures();
    expect((await history()).find(item => item.weekStart === week.weekStart)?.summary).toMatchObject({
      spending: 12.5, spendingMoney: { amount: "12.50", currency: "ZMW" },
      netWorth: { asOf: week.weekEnd, currentMoney: { amount: "100.00", currency: "ZMW" } },
    });

    await db.update(transactions).set({ amount: "80.25" }).where(eq(transactions.id, posting.id));
    await seedLegacyCashCapture(reader.householdId, week.weekEnd, { accountId: worthAccount, balance: "300.00" });
    const householdScope = eq(households.id, reader.householdId);
    await db.update(households).set({ currency: null }).where(householdScope);
    try {
      const refused = await request(reader.app).get("/api/weekly-recap/history").set(reader.headers).expect(422);
      expect(refused.body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
      expect(refused.body).not.toHaveProperty("data");
      expect(await readCaptures()).toEqual(baseline);
    } finally {
      await db.update(households).set({ currency: "ZAR" }).where(householdScope);
    }
    const beforeCalendarChange = await history();
    expect(beforeCalendarChange[0].summary).toMatchObject({
      spending: 0, spendingMoney: { amount: "0.00", currency: "ZAR" },
    });
    expect(beforeCalendarChange.find(item => item.weekStart === week.weekStart)?.summary).toMatchObject({
      spending: 12.5, spendingMoney: { amount: "12.50", currency: "ZMW" },
      netWorth: { currentMoney: { amount: "100.00", currency: "ZMW" } },
    });
    expect(beforeCalendarChange.find(item => item.weekStart === absent.weekStart)?.summary).toMatchObject(missing);
    expect(beforeCalendarChange.find(item => item.weekStart === empty.weekStart)?.summary)
      .toMatchObject({ spending: 0, spendingMoney: { amount: "0.00", currency: "ZMW" } });

    // Keep both saved ranges closest to their completed slots even on a UTC Sunday.
    const firstDayOfWeek = new Date().getUTCDay() === 0 ? "Saturday" : "Monday";
    await db.insert(userDisplaySettings).values({ userId: reader.userId, firstDayOfWeek })
      .onConflictDoUpdate({ target: userDisplaySettings.userId, set: { firstDayOfWeek } });
    const capturedWeek = (data: WeeklyRecapHistoryData["history"]) =>
      data.find(item => item.weekStart === week.weekStart && item.weekEnd === week.weekEnd);
    const retained = {
      spending: 12.5, spendingMoney: { amount: "12.50", currency: "ZMW" },
      netWorth: { asOf: week.weekEnd, currentMoney: { amount: "100.00", currency: "ZMW" } },
    };
    const frozen = await history();
    expect(frozen).toHaveLength(8);
    expect(capturedWeek(frozen)?.summary).toMatchObject(retained);
    for (const id of [posting.id, expenseAccount, worthAccount, snapshot.id]) expect(JSON.stringify(frozen)).not.toContain(id);
    expect(JSON.stringify(frozen)).not.toContain("provenance");
    expect(await readCaptures()).toEqual(baseline);

    // A still-visible posting on a different account cannot prove the captured pair.
    await db.update(transactions).set({ accountId: worthAccount }).where(eq(transactions.id, posting.id));
    expect(capturedWeek(await history())?.summary).toMatchObject({ ...missing, netWorth: retained.netWorth });
    await db.update(transactions).set({ accountId: expenseAccount }).where(eq(transactions.id, posting.id));

    const assertVisible = visibility.assertReportExportVisibility;
    const publication = vi.spyOn(visibility, "assertReportExportVisibility").mockImplementationOnce(async (...args) => {
      await db.update(accounts).set({ hideTransactions: true }).where(eq(accounts.id, expenseAccount));
      await assertVisible(...args);
    });
    expect(capturedWeek(await history())?.summary).toMatchObject({ ...missing, netWorth: retained.netWorth });
    expect(publication).toHaveBeenCalledTimes(2);
    expect(await readCaptures()).toEqual(baseline);

    // Change only the amount in the previously accepted zero, keeping its other facts and sources intact.
    const zero = emptyCapture.sections.spending;
    if (zero.status !== "available") throw new Error("The stored zero must be available");
    const [malformed] = await db.update(captures).set({
      sections: sql`jsonb_set(${captures.sections}, '{spending,facts,totalMoney,amount}', to_jsonb(''::text), false)`,
    }).where(and(eq(captures.recipientUserId, reader.userId), eq(captures.householdId, reader.householdId),
      eq(captures.periodStart, empty.weekStart), eq(captures.periodEnd, empty.weekEnd), eq(captures.version, 1)))
      .returning({ sections: captures.sections });
    expect(malformed.sections).toEqual({
      ...emptyCapture.sections,
      spending: { ...zero, facts: { ...zero.facts, totalMoney: { amount: "", currency: "ZMW" } } },
    });
    expect((await history()).find(item => item.weekStart === empty.weekStart)?.summary).toMatchObject(missing);
  }, 30_000);
});
