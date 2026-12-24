import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { and, eq, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { accounts, auditLogs, dataExports, transactions, transactionSplits } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { resolvedDatedFlowFxRate } from "../../../repositories/fx/resolvedFxRate";

const day = "2026-10-16";
const rateDay = "2026-10-17";
const unquoted = "BWP";
const money = (amount: string, currency = "ZMW") => ({ amount, currency });

describe("FIN-05 signed drill-down and creator CSV use booked units", () => {
  let owner: SignedHousehold;
  let peer: SignedHousehold;
  let accountId: string;
  let merchantId: string;

  const post = (path: string, body: object) => request(owner.app).post(path).set(owner.headers).send(body);
  const drilldown = (from: string, extra: object = {}) => request(owner.app)
    .get("/api/reports/transactions").set(owner.headers).query({
      from, to: from, scope: "household", merchantId, type: "expense", includePending: "false", ...extra,
    });
  const csvInput = (date: string) => ({
    reportType: "transactions", format: "csv", scope: "household", startDate: date, endDate: date,
    merchantId, type: "expense", includePending: false, sort: "amount_desc",
  });
  const download = (id: string) => request(owner.app).get(`/api/reports/exports/${id}?download=true`).set(owner.headers);

  beforeAll(async () => {
    owner = await createSignedHousehold("fin05-report-owner", "ZMW");
    peer = await createSignedHousehold("fin05-report-peer", "ZMW");
    accountId = await insertAccount(owner, { currency: "USD" });
    const merchant = await post("/api/merchants", { name: "Signed report merchant", category: "Shopping" }).expect(201);
    merchantId = merchant.body.data.merchant.id as string;
  }, 30_000);

  afterAll(async () => {
    if (owner) await owner.cleanup();
    if (peer) await peer.cleanup();
  });

  it("preserves exact split amounts and CSV, then refuses an eligible unknown denomination", async () => {
    await post("/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", date: day, validThrough: day, rate: "2.50",
    }).expect(201);
    const purchase = await post("/api/transactions", {
      name: "Booked USD purchase", accountId, merchantId, date: day, type: "expense",
      amount: money("12.00", "USD"), idempotencyKey: randomUUID(),
      splits: [{ amount: money("7.00", "USD") }, { amount: money("5.00", "USD") }],
    }).expect(201);
    const id = purchase.body.data.id as string;
    // Exercise historical custody that has a different current unit.
    await db.update(accounts).set({ currency: "ZMW" }).where(eq(accounts.id, accountId));
    const separate = await post("/api/merchants", { name: "Separate report merchant", category: "Shopping" }).expect(201);
    const separateId = separate.body.data.merchant.id as string;
    const hidden = await insertAccount(owner, { hideTransactions: true });
    const privateAccount = await insertAccount(owner, { ownerUserId: peer.userId, isPrivate: true });
    const retired = await insertAccount(owner, { deletedAt: new Date() });
    const foreign = await insertAccount(peer);
    const row = { householdId: owner.householdId, accountId, ownerUserId: owner.userId, merchantId,
      date: day, type: "expense" as const, name: "Scoped legacy posting", currency: null, amount: "1.00" };
    await db.insert(transactions).values([
      { ...row, accountId: hidden, currency: unquoted },
      { ...row, accountId: privateAccount, ownerUserId: peer.userId },
      { ...row, accountId: retired },
      { ...row, accountId: foreign },
      { ...row, isPrivate: true, ownerUserId: peer.userId },
      { ...row, isPending: true },
      { ...row, isExcludedFromReports: true },
      { ...row, merchantId: separateId, currency: unquoted },
      { ...row, type: "income", currency: unquoted },
    ]);

    const first = await drilldown(day, { sort: "amount_desc", limit: 1 }).expect(200);
    expect(first.body.data.items).toMatchObject([{ id, splitId: expect.any(String), currency: "USD", baseCurrency: "ZMW",
      amount: money("7.00", "USD"), signedAmount: money("-7.00", "USD"),
      amountBase: money("17.50"), signedAmountBase: money("-17.50") }]);
    const second = await drilldown(day, { sort: "amount_desc", limit: 1, cursor: first.body.data.page.nextCursor }).expect(200);
    expect(second.body.data.items).toMatchObject([{ id, splitId: expect.any(String), currency: "USD", baseCurrency: "ZMW",
      amount: money("5.00", "USD"), signedAmount: money("-5.00", "USD"),
      amountBase: money("12.50"), signedAmountBase: money("-12.50") }]);
    expect(second.body.data.items[0].splitId).not.toBe(first.body.data.items[0].splitId);
    expect(second.body.data.page.nextCursor).toBeNull();

    const ascFirst = await drilldown(day, { sort: "amount_asc", limit: 1 }).expect(200);
    expect(ascFirst.body.data.items).toEqual(second.body.data.items);
    const ascCursor = ascFirst.body.data.page.nextCursor;
    expect(ascCursor).toEqual(expect.any(String));
    const ascSecond = await drilldown(day, { sort: "amount_asc", limit: 1, cursor: ascCursor }).expect(200);
    expect(ascSecond.body.data.items).toEqual(first.body.data.items);
    expect(ascSecond.body.data.page.nextCursor).toBeNull();

    const exported = await post("/api/reports/exports", csvInput(day)).expect(200);
    expect(exported.body.data).toMatchObject({ status: "completed", recordCount: 2 });
    const exportId = exported.body.data.id as string;
    const knownCsv = await download(exportId).expect(200).expect("Content-Type", /text\/csv/);
    expect(parse(knownCsv.text, { columns: true })).toMatchObject([
      { transactionId: id, splitId: first.body.data.items[0].splitId, amount: "7.00", currency: "USD",
        amountBase: "17.50", baseCurrency: "ZMW" },
      { transactionId: id, splitId: second.body.data.items[0].splitId, amount: "5.00", currency: "USD",
        amountBase: "12.50", baseCurrency: "ZMW" },
    ]);

    const [unknown] = await db.insert(transactions).values(row).returning({ id: transactions.id });
    await db.insert(transactionSplits).values({ transactionId: unknown.id, amount: row.amount });
    const refusal = { success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } };
    for (const currency of [null, "   ", "U1D"]) {
      await db.update(transactions).set({ currency }).where(eq(transactions.id, unknown.id));
      const result = await drilldown(day, { sort: "amount_desc", limit: 1 }).expect(422);
      expect(result.body).toMatchObject(refusal);
      expect(result.body.error.details).toBeUndefined();
      expect(result.body.data).toBeUndefined();
    }

    const exportRefusal = await post("/api/reports/exports", csvInput(day)).expect(422);
    expect(exportRefusal.body).toMatchObject(refusal);
    expect(exportRefusal.body.data).toBeUndefined();
    const downloadRefusal = await download(exportId).expect(422).expect("Content-Type", /application\/json/);
    expect(downloadRefusal.body).toMatchObject(refusal);
    const jobs = await db.select().from(dataExports).where(and(
      eq(dataExports.householdId, owner.householdId), eq(dataExports.dateRangeStart, day),
    ));
    expect(jobs).toHaveLength(2);
    expect(jobs.find((job) => job.status === "failed")).toMatchObject({ fileUrl: null, recordCount: null });
    const audits = await db.select({ action: auditLogs.action, entityId: auditLogs.entityId }).from(auditLogs)
      .where(and(eq(auditLogs.userId, owner.userId), eq(auditLogs.entityType, "data_export")));
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(expect.arrayContaining([
      { entityId: exportId, action: "CREATE" }, { entityId: exportId, action: "PROCESS" },
    ]));
  }, 30_000);

  it("pages same-day allocations with equal amounts by split ID in both directions", async () => {
    const date = "2026-10-18";
    const visibleAccountId = await insertAccount(owner);
    const hiddenAccountId = await insertAccount(owner, { hideTransactions: true });
    const purchase = await post("/api/transactions", {
      name: "Equal booked split amounts", accountId: visibleAccountId, merchantId, date, type: "expense",
      amount: money("10.00"), idempotencyKey: randomUUID(),
      splits: [{ amount: money("5.00") }, { amount: money("5.00") }],
    }).expect(201);
    const id = purchase.body.data.id as string;
    const splits = await db.select({ id: transactionSplits.id }).from(transactionSplits)
      .where(eq(transactionSplits.transactionId, id));
    expect(splits).toHaveLength(2);
    const [lowerSplitId, higherSplitId] = splits.map((split) => split.id).sort();

    await db.insert(transactions).values({
      householdId: owner.householdId, accountId: hiddenAccountId, ownerUserId: owner.userId, merchantId,
      date, type: "expense", name: "Hidden posting without a quote", currency: unquoted, amount: "5.00",
    });

    for (const sort of ["amount_asc", "amount_desc"] as const) {
      const [firstSplitId, secondSplitId] = sort === "amount_asc"
        ? [lowerSplitId, higherSplitId]
        : [higherSplitId, lowerSplitId];
      const first = await drilldown(date, { sort, limit: 1 }).expect(200);
      expect(first.body.data.items).toMatchObject([{ id, splitId: firstSplitId, amountBase: money("5.00") }]);
      const cursor = first.body.data.page.nextCursor;
      expect(cursor).toEqual(expect.any(String));

      const second = await drilldown(date, { sort, limit: 1, cursor }).expect(200);
      expect(second.body.data.items).toMatchObject([{ id, splitId: secondSplitId, amountBase: money("5.00") }]);
      expect(second.body.data.page.nextCursor).toBeNull();
    }
  });

  it("keeps the date and pair refusal for a selected booked currency with no eligible rate", async () => {
    const { rows: rates } = await db.execute<{ rate: string | null }>(sql`
      SELECT ${resolvedDatedFlowFxRate(owner.householdId, sql`${unquoted}::text`, "ZMW", sql`${rateDay}::date`)} AS rate
    `);
    expect(rates).toEqual([{ rate: null }]);
    await db.insert(transactions).values({
      householdId: owner.householdId, accountId, ownerUserId: owner.userId, merchantId, date: rateDay,
      type: "expense", name: "Booked foreign expense without a quote", currency: unquoted, amount: "5.00",
    });
    const missingFx = { success: false,
      error: { code: "MISSING_FX_RATE", details: { from: unquoted, to: "ZMW", date: rateDay } },
    };
    const response = await drilldown(rateDay).expect(422);
    expect(response.body).toMatchObject(missingFx);
    expect(response.body.data).toBeUndefined();
    const csv = await post("/api/reports/exports", csvInput(rateDay)).expect(422);
    expect(csv.body).toMatchObject(missingFx);
  });
});
