import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { and, eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLogs, dataExports, householdMembers, transactions, transactionSplits, transactionTags } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { resolvedDatedFlowFxRate } from "../../../repositories/fx/resolvedFxRate";

const date = "2026-10-17";
const modes = ["category", "categoryGroup", "tag"] as const;
type Mode = (typeof modes)[number];
type BreakdownGroup = Mode | "merchant" | "merchantCategory";
const money = (amount: string, currency = "ZMW") => ({ amount, currency });

function post(actor: SignedHousehold, path: string, body: object) {
  return request(actor.app).post(path).set(actor.headers).send(body);
}

function breakdown(actor: SignedHousehold, groupBy: BreakdownGroup, filters: Record<string, string> = {}) {
  return request(actor.app).get("/api/reports/spending/breakdown").set(actor.headers)
    .query({ from: date, to: date, scope: "household", groupBy, limit: 1, ...filters });
}

function createExport(actor: SignedHousehold, groupBy: Mode) {
  return post(actor, "/api/reports/exports", {
    reportType: "spending", format: "csv", scope: "household", groupBy, startDate: date, endDate: date,
  });
}

function download(actor: SignedHousehold, id: string) {
  return request(actor.app).get("/api/reports/exports/" + id).set(actor.headers).query({ download: true });
}

async function createGrouping(actor: SignedHousehold, label: string) {
  const group = await post(actor, "/api/categories/groups", { name: label, type: "expenses" }).expect(201);
  const groupId = group.body.data.group.id as string;
  const category = await post(actor, "/api/categories", { name: label, groupId }).expect(201);
  const tag = await post(actor, "/api/tags", { name: label }).expect(201);
  return { category: category.body.data.category.id as string, categoryGroup: groupId, tag: tag.body.data.id as string };
}

function expectFinancialDataUnavailable(response: request.Response) {
  expect(response.body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
  expect(response.body.error.details).toBeUndefined();
  expect(response.body.data).toBeUndefined();
}

describe("FIN-05 spending reports require the booked currency of visible category, group and tag entries", () => {
  let reader: SignedHousehold;
  let peer: SignedHousehold;

  beforeAll(async () => {
    reader = await createSignedHousehold("fin05-breakdown", "ZMW");
    peer = await createSignedHousehold("fin05-breakdown-peer", "ZMW");
    await db.insert(householdMembers).values({ householdId: reader.householdId, userId: peer.userId, role: "member" });
  }, 30_000);

  afterAll(async () => {
    if (reader) await reader.cleanup();
    if (peer) await peer.cleanup();
  });

  it("checks the same eligible split rows before ranking JSON and publishing or regenerating CSV", async () => {
    const known = await createGrouping(reader, "Booked spending");
    const legacy = await createGrouping(reader, "Legacy spending");
    const usd = await insertAccount(reader, { currency: "USD" });
    const account = await insertAccount(reader);
    const hidden = await insertAccount(reader, { hideTransactions: true });
    const foreign = await insertAccount(peer);

    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date, validThrough: date,
    }).expect(201);

    const posted = await post(reader, "/api/transactions", {
      accountId: usd, date, type: "expense", name: "Booked spending with a dated rate",
      amount: money("8.00", "USD"), idempotencyKey: randomUUID(), categoryId: legacy.category,
      splits: [{ categoryId: known.category, amount: money("8.00", "USD") }],
    }).expect(201);
    await db.insert(transactionTags).values({ transactionId: posted.body.data.id as string, tagId: known.tag });

    const unknown = { householdId: reader.householdId, ownerUserId: reader.userId, accountId: account,
      date, type: "expense" as const, name: "Legacy expense with an unknown unit", amount: "1.00", currency: null };
    await db.insert(transactions).values([
      { ...unknown, accountId: hidden },
      { ...unknown, ownerUserId: peer.userId, isPrivate: true },
      { ...unknown, householdId: peer.householdId, ownerUserId: peer.userId, accountId: foreign },
    ]);

    const artifacts = new Map<Mode, string>();
    for (const mode of modes) {
      const json = await breakdown(reader, mode).expect(200);
      expect(json.body.data).toMatchObject({
        total: money("20.00"),
        items: [{ entityId: known[mode], label: "Booked spending", value: money("20.00"), percent: 100 }],
      });
      const created = await createExport(reader, mode).expect(200);
      expect(created.body.data).toMatchObject({ status: "completed", recordCount: 1 });
      const id = created.body.data.id as string;
      artifacts.set(mode, id);
      const csv = await download(reader, id).expect(200).expect("Content-Type", /text\/csv/);
      expect(parse(csv.text, { columns: true })).toEqual([
        { groupBy: mode, label: "Booked spending", amount: "20.00", currency: "ZMW", percent: "100" },
      ]);
    }

    const [unproven] = await db.insert(transactions).values({ ...unknown, categoryId: known.category })
      .returning({ id: transactions.id });
    await db.insert(transactionSplits).values({ transactionId: unproven.id, categoryId: legacy.category, amount: "1.00" });
    await db.insert(transactionTags).values({ transactionId: unproven.id, tagId: legacy.tag });

    for (const mode of ["category", "categoryGroup"] as const) {
      const filtered = await breakdown(reader, mode, { categoryGroupId: known.categoryGroup }).expect(200);
      expect(filtered.body.data).toMatchObject({ total: money("20.00"), items: [{ entityId: known[mode] }] });
    }
    for (const currency of [null, "   ", "U1D"]) {
      await db.update(transactions).set({ currency }).where(eq(transactions.id, unproven.id));
      for (const mode of modes) {
        expectFinancialDataUnavailable(await breakdown(reader, mode).expect(422));
      }
    }
    for (const [mode, id] of artifacts) {
      expectFinancialDataUnavailable(await createExport(reader, mode).expect(422));
      const refused = await download(reader, id).expect(422).expect("Content-Type", /application\/json/);
      expectFinancialDataUnavailable(refused);
      expect(refused.headers["content-disposition"]).toBeUndefined();
    }

    const { rows } = await db.execute<{ rate: string | null }>(sql`
      SELECT ${resolvedDatedFlowFxRate(reader.householdId, sql`'XTS'::text`, "ZMW", sql`${date}::date`)} AS rate
    `);
    expect(rows).toEqual([{ rate: null }]);
    await db.update(transactions).set({ currency: "XTS" }).where(eq(transactions.id, unproven.id));
    for (const [mode, id] of artifacts) {
      const missing = await breakdown(reader, mode).expect(422);
      expect(missing.body).toMatchObject({
        success: false, error: { code: "MISSING_FX_RATE", details: { from: "XTS", to: "ZMW", date } },
      });
      expect((await createExport(reader, mode).expect(422)).body).toEqual(missing.body);
      expect((await download(reader, id).expect(422)).body).toEqual(missing.body);
    }

    const jobs = await db.select().from(dataExports).where(and(
      eq(dataExports.householdId, reader.householdId), eq(dataExports.dateRangeStart, date),
    ));
    const failed = jobs.filter(job => job.status === "failed");
    expect(jobs).toHaveLength(9);
    expect(failed).toHaveLength(6);
    for (const job of failed) expect(job).toMatchObject({ fileUrl: null, recordCount: null });
    const publications = await db.select({ id: auditLogs.entityId, action: auditLogs.action }).from(auditLogs)
      .where(and(eq(auditLogs.entityType, "data_export"), inArray(auditLogs.entityId, jobs.map(job => job.id))));
    for (const id of artifacts.values()) {
      expect(publications.filter(entry => entry.id === id).map(entry => entry.action).sort()).toEqual(["CREATE", "PROCESS"]);
    }
    expect(publications.filter(entry => failed.some(job => job.id === entry.id))).toEqual([]);
  }, 60_000);

  it("reconciles every child of each selected parent before pricing or ranking", async () => {
    const current = "2026-10-26";
    const prior = "2026-10-19";
    const selected = await createGrouping(reader, "Selected split");
    const other = await createGrouping(reader, "Other split");
    const merchant = await post(reader, "/api/merchants", { name: "Selected split merchant" }).expect(201);
    const otherMerchant = await post(reader, "/api/merchants", { name: "Other split merchant" }).expect(201);
    const selectedMerchantId = merchant.body.data.merchant.id as string;
    const otherMerchantId = otherMerchant.body.data.merchant.id as string;
    const accountId = await insertAccount(reader);
    const hidden = await insertAccount(reader, { hideTransactions: true });
    const expense = { householdId: reader.householdId, ownerUserId: reader.userId, accountId,
      date: current, currency: "ZMW", type: "expense" as const, name: "Legacy split posting" };
    const selectedSplit = { categoryId: selected.category, merchantId: selectedMerchantId };
    const otherSplit = { categoryId: other.category, merchantId: otherMerchantId };
    const [partial, earlier, negative, hiddenParent, privateParent] = await db.insert(transactions).values([
      { ...expense, amount: "100.00" },
      { ...expense, date: prior, amount: "75.00" },
      { ...expense, date: prior, amount: "-5.00" },
      { ...expense, accountId: hidden, amount: "9.00" },
      { ...expense, ownerUserId: peer.userId, isPrivate: true, amount: "9.00" },
    ]).returning({ id: transactions.id });
    await db.insert(transactionSplits).values([
      { ...selectedSplit, transactionId: partial.id, amount: "40.00" },
      { ...selectedSplit, transactionId: earlier.id, amount: "60.00" },
      { ...selectedSplit, transactionId: negative.id, amount: "-2.00" },
      { ...selectedSplit, transactionId: hiddenParent.id, amount: "1.00" },
      { ...selectedSplit, transactionId: privateParent.id, amount: "1.00" },
    ]);

    const booked = await post(reader, "/api/transactions", {
      accountId, date: current, type: "expense", name: "Valid split posting", amount: money("25.00"),
      idempotencyKey: randomUUID(), splits: [
        { ...selectedSplit, amount: money("10.00") },
        { ...otherSplit, amount: money("15.00") },
      ],
    }).expect(201);
    const bookedId = booked.body.data.id as string;
    const at = (day: string, groupBy: BreakdownGroup, filters: Record<string, string> = {}) =>
      breakdown(reader, groupBy, { from: day, to: day, ...filters });

    for (const mode of [...modes, "merchant", "merchantCategory"] as const) {
      expectFinancialDataUnavailable(await at(current, mode).expect(422));
    }
    expectFinancialDataUnavailable(await at(prior, "category").expect(422));

    const opposite = and(eq(transactionSplits.transactionId, bookedId), eq(transactionSplits.categoryId, other.category));
    // Over-allocation on one parent cancels the shortfall on another in a report-wide sum.
    await db.update(transactionSplits).set({ amount: "75.00" }).where(opposite);
    expectFinancialDataUnavailable(await at(current, "category").expect(422));
    expectFinancialDataUnavailable(await at(current, "category", { categoryGroupId: selected.categoryGroup }).expect(422));
    expectFinancialDataUnavailable(await at(current, "category", { merchantId: selectedMerchantId }).expect(422));

    await db.update(transactionSplits).set({ amount: "15.00" }).where(opposite);
    await db.insert(transactionSplits).values([
      { ...otherSplit, transactionId: partial.id, amount: "60.00" },
      { ...otherSplit, transactionId: earlier.id, amount: "15.00" },
      { ...otherSplit, transactionId: negative.id, amount: "-3.00" },
    ]);
    const priced = await at(current, "category", { limit: "10" }).expect(200);
    expect(priced.body.data).toMatchObject({
      total: money("125.00"),
      items: [{ entityId: other.category, value: money("75.00") }, { entityId: selected.category, value: money("50.00") }],
    });
    const signed = await at(prior, "category", { limit: "10" }).expect(200);
    expect(signed.body.data).toMatchObject({
      total: money("70.00"),
      items: [{ entityId: selected.category, value: money("58.00") }, { entityId: other.category, value: money("12.00") }],
    });

    const [unselected] = await db.insert(transactions).values({ ...expense, amount: "9.00" })
      .returning({ id: transactions.id });
    await db.insert(transactionSplits).values({ ...otherSplit, transactionId: unselected.id, amount: "1.00" });
    expectFinancialDataUnavailable(await at(current, "category").expect(422));
    const selectors: Array<Record<string, string>> = [
      { categoryGroupId: selected.categoryGroup }, { merchantId: selectedMerchantId },
    ];
    for (const selector of selectors) {
      const filtered = await at(current, "category", selector).expect(200);
      expect(filtered.body.data).toMatchObject({ total: money("50.00"), items: [{ entityId: selected.category }] });
    }

    // Postgres numeric NaN compares equal to itself, so equality alone cannot prove these inputs.
    await db.update(transactions).set({ amount: "NaN" }).where(eq(transactions.id, unselected.id));
    await db.update(transactionSplits).set({ amount: "NaN" }).where(eq(transactionSplits.transactionId, unselected.id));
    expectFinancialDataUnavailable(await at(current, "category", { categoryGroupId: other.categoryGroup }).expect(422));
  }, 60_000);
});
