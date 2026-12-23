import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { and, eq, inArray, sql } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLogs, dataExports, transactions, transactionSplits, transactionTags } from "@shared/schema";
import type { ReportsSpendingBreakdownResponse } from "@shared/reports";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";

const money = (amount: string, currency = "ZMW") => ({ amount, currency });
const merchantDay = "2026-10-11";
const tagDay = "2026-10-12";
const accountDay = "2026-10-13";
const rateDay = "2026-10-14";
const unpricedCurrency = "BWP";

function post(actor: SignedHousehold, path: string, body: object) {
  return request(actor.app).post(path).set(actor.headers).send(body);
}

async function purchase(actor: SignedHousehold, accountId: string, date: string, amount: string, merchantId?: string) {
  const response = await post(actor, "/api/transactions", {
    accountId, date, type: "expense", name: "Synthetic signed purchase", amount: money(amount), merchantId,
    idempotencyKey: randomUUID(),
  }).expect(201);
  return response.body.data.id as string;
}

async function createMerchant(actor: SignedHousehold, name: string, category: string) {
  const response = await post(actor, "/api/merchants", { name, category }).expect(201);
  return response.body.data.merchant.id as string;
}

async function createTag(actor: SignedHousehold, name: string, memberSpecific = false) {
  const response = await post(actor, "/api/tags", {
    name, ...(memberSpecific ? { memberSpecific: true, memberId: actor.userId } : {}),
  }).expect(201);
  return response.body.data.id as string;
}

async function createExpenseCategory(actor: SignedHousehold, name: string) {
  const group = await post(actor, "/api/categories/groups", { name, type: "expenses" }).expect(201);
  const groupId = group.body.data.group.id as string;
  const category = await post(actor, "/api/categories", { name, groupId }).expect(201);
  return { groupId, categoryId: category.body.data.category.id as string };
}

async function breakdown(actor: SignedHousehold, date: string, groupBy: string, filters: Record<string, string> = {}) {
  const response = await request(actor.app).get("/api/reports/spending/breakdown").set(actor.headers)
    .query({ from: date, to: date, scope: "household", groupBy, ...filters }).expect(200);
  return response.body.data as ReportsSpendingBreakdownResponse;
}

describe("C3 spending reports keep effective attribution in the transaction's household", () => {
  let reader: SignedHousehold;
  let peer: SignedHousehold;
  let readerAccount: string;
  let peerAccount: string;

  beforeAll(async () => {
    reader = await createSignedHousehold("c313-spend-a", "ZMW");
    peer = await createSignedHousehold("c313-spend-b", "ZMW");
    readerAccount = await insertAccount(reader, { balance: "200.00", initialBalance: "200.00" });
    peerAccount = await insertAccount(peer);
  }, 30_000);

  afterAll(async () => {
    if (reader) await reader.cleanup();
    if (peer) await peer.cleanup();
  });

  it("uses the same scoped merchant attribution for labels, filters, totals and CSV", async () => {
    await purchase(reader, readerAccount, merchantDay, "5.00");
    const local = await createMerchant(reader, "Local merchant", "Local dining");
    const other = await createMerchant(peer, "Other household merchant", "Other household dining");
    await purchase(reader, readerAccount, merchantDay, "20.00", local);
    await purchase(peer, peerAccount, merchantDay, "7.00", other);
    const archived = await request(reader.app).delete(`/api/merchants/${local}`).set(reader.headers).expect(200);
    expect(archived.body.data).toMatchObject({ action: "archive", merchant: { id: local, isActive: false } });

    // Legacy fixtures exercise existing FK-valid relationships. Signed writers
    // produce the positive controls above.
    const splitParent = randomUUID();
    await db.insert(transactions).values([
      { householdId: reader.householdId, accountId: readerAccount, ownerUserId: reader.userId,
        currency: "ZMW", name: "Synthetic legacy purchase", date: merchantDay, type: "expense", amount: "25.00", merchantId: other },
      { id: splitParent, householdId: reader.householdId, accountId: readerAccount, ownerUserId: reader.userId,
        currency: "ZMW", name: "Synthetic legacy split purchase", date: merchantDay, type: "expense", amount: "50.00", merchantId: local },
    ]);
    await db.insert(transactionSplits).values([
      { transactionId: splitParent, merchantId: local, amount: "10.00" },
      { transactionId: splitParent, amount: "15.00" },
      { transactionId: splitParent, merchantId: other, amount: "25.00" },
    ]);

    const byMerchant = await breakdown(reader, merchantDay, "merchant");
    expect(byMerchant.total).toEqual(money("100.00"));
    expect(byMerchant.items).toMatchObject([
      { entityId: "no-merchant", label: "No merchant", value: money("55.00"), percent: 55 },
      { entityId: local, label: "Local merchant", value: money("45.00"), percent: 45 },
    ]);
    const byMerchantCategory = await breakdown(reader, merchantDay, "merchantCategory");
    expect(byMerchantCategory.total).toEqual(money("100.00"));
    expect(byMerchantCategory.items).toMatchObject([
      { label: "Uncategorized", value: money("55.00"), percent: 55 },
      { label: "Local dining", value: money("45.00"), percent: 45 },
    ]);
    expect(await breakdown(reader, merchantDay, "category", { merchantId: local })).toMatchObject({
      total: money("45.00"), items: [{ label: "Uncategorized", value: money("45.00"), percent: 100 }],
    });
    for (const groupBy of ["merchant", "category"]) {
      expect(await breakdown(reader, merchantDay, groupBy, { merchantId: other })).toMatchObject({
        total: money("0.00"), items: [],
      });
    }
    expect(await breakdown(peer, merchantDay, "merchant", { merchantId: other })).toMatchObject({
      total: money("7.00"), items: [{ entityId: other, label: "Other household merchant", value: money("7.00") }],
    });

    const created = await post(reader, "/api/reports/exports", {
      reportType: "spending", format: "csv", scope: "household", groupBy: "merchant",
      startDate: merchantDay, endDate: merchantDay,
    }).expect(200);
    expect(created.body.data).toMatchObject({ status: "completed", recordCount: 2 });
    const download = await request(reader.app).get(`/api/reports/exports/${created.body.data.id}?download=true`)
      .set(reader.headers).expect(200).expect("Content-Type", /text\/csv/);
    expect(parse(download.text, { columns: true })).toEqual([
      { groupBy: "merchant", label: "No merchant", amount: "55.00", currency: "ZMW", percent: "55" },
      { groupBy: "merchant", label: "Local merchant", amount: "45.00", currency: "ZMW", percent: "45" },
    ]);
  });

  it("counts each same-household tag and uses one Untagged bucket entry for a foreign-only link set", async () => {
    const local = await createTag(reader, "Reader tag");
    const historical = await createTag(reader, "Reader historical tag", true);
    const other = await createTag(peer, "Other household tag");
    const otherSecond = await createTag(peer, "Other household second tag");
    const mixed = await purchase(reader, readerAccount, tagDay, "18.00");
    const foreignOnly = await purchase(reader, readerAccount, tagDay, "12.00");
    await purchase(reader, readerAccount, tagDay, "8.00");
    await post(reader, `/api/tags/transaction/${mixed}`, { tagIds: [local, historical] }).expect(200);
    const archived = await post(reader, `/api/tags/${historical}/archive`, {}).expect(200);
    expect(archived.body.data.tag).toMatchObject({ id: historical, isArchived: true, memberSpecific: true });
    await db.insert(transactionTags).values([
      { transactionId: mixed, tagId: other },
      { transactionId: foreignOnly, tagId: other },
      { transactionId: foreignOnly, tagId: otherSecond },
    ]);

    const report = await breakdown(reader, tagDay, "tag");
    expect(report.total).toEqual(money("56.00"));
    expect(report.items).toHaveLength(3);
    expect(report.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityId: "untagged", label: "Untagged", value: money("20.00") }),
      expect.objectContaining({ entityId: local, label: "Reader tag", value: money("18.00") }),
      expect.objectContaining({ entityId: historical, label: "Reader historical tag", value: money("18.00") }),
    ]));
  });

  it("excludes mismatched account custody from spending and its rate preflight", async () => {
    await purchase(reader, readerAccount, accountDay, "11.00");
    await purchase(peer, peerAccount, accountDay, "13.00");
    const foreignCurrencyAccount = await insertAccount(peer, { currency: "XTS" });
    await db.insert(transactions).values([
      { householdId: reader.householdId, accountId: peerAccount, ownerUserId: reader.userId,
        currency: "ZMW", name: "Synthetic legacy account reference", date: accountDay, type: "expense", amount: "9.00" },
      { householdId: reader.householdId, accountId: foreignCurrencyAccount, ownerUserId: reader.userId,
        currency: "XTS", name: "Synthetic legacy rate reference", date: accountDay, type: "expense", amount: "37.00" },
    ]);
    expect(await breakdown(reader, accountDay, "category")).toMatchObject({
      total: money("11.00"), items: [{ label: "Uncategorized", value: money("11.00") }],
    });
    expect(await breakdown(peer, accountDay, "category")).toMatchObject({
      total: money("13.00"), items: [{ label: "Uncategorized", value: money("13.00") }],
    });
  });

  it("refuses unknown booked units only for visible, matching splits in JSON and CSV", async () => {
    const date = "2026-10-15";
    const merchantId = await createMerchant(reader, "Legacy spending merchant", "Legacy class");
    const differentMerchant = await createMerchant(reader, "Separate legacy merchant", "Other class");
    const memberAccount = await insertAccount(reader, { ownerUserId: peer.userId, isPrivate: true });
    const hiddenAccount = await insertAccount(reader, { hideTransactions: true });
    const retiredAccount = await insertAccount(reader, { deletedAt: new Date() });
    const row = { householdId: reader.householdId, accountId: readerAccount, ownerUserId: reader.userId,
      date, type: "expense" as const, name: "Legacy split posting", currency: null, amount: "9.00" };
    const [privateAccount, privateTransaction, hidden, retired, other] = await db.insert(transactions).values([
      { ...row, accountId: memberAccount, ownerUserId: peer.userId },
      { ...row, isPrivate: true, ownerUserId: peer.userId },
      { ...row, accountId: hiddenAccount },
      { ...row, accountId: retiredAccount },
      { ...row, merchantId },
    ]).returning({ id: transactions.id });
    await db.insert(transactionSplits).values([
      ...[privateAccount, privateTransaction, hidden, retired].map(({ id }) =>
        ({ transactionId: id, merchantId, amount: "9.00" })),
      { transactionId: other.id, merchantId: differentMerchant, amount: "9.00" },
    ]);

    expect(await breakdown(reader, date, "category", { merchantId })).toMatchObject({
      range: { baseCurrency: "ZMW" }, total: money("0.00"), items: [],
    });

    const category = await createExpenseCategory(reader, "Recognizable legacy split");
    const [known] = await db.insert(transactions).values({ ...row, currency: "zmw" }).returning({ id: transactions.id });
    const [unknown] = await db.insert(transactions).values({ ...row, amount: "1.00" }).returning({ id: transactions.id });
    await db.insert(transactionSplits).values([
      { transactionId: known.id, merchantId, categoryId: category.categoryId, amount: "9.00" },
      { transactionId: unknown.id, merchantId, amount: "1.00" },
    ]);
    const expected = { success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } };
    // The storage check requires three characters, so use a padded blank.
    for (const currency of [null, "   ", "U1D"]) {
      await db.update(transactions).set({ currency }).where(eq(transactions.id, unknown.id));
      const response = await request(reader.app).get("/api/reports/spending/breakdown").set(reader.headers)
        .query({ from: date, to: date, scope: "household", groupBy: "category", merchantId, limit: "1" })
        .expect(422);
      expect(response.body).toMatchObject(expected);
      expect(response.body.error.details).toBeUndefined();
      expect(response.body.data).toBeUndefined();
    }

    const csv = await post(reader, "/api/reports/exports", {
      reportType: "spending", format: "csv", scope: "household", groupBy: "category",
      startDate: date, endDate: date, merchantId,
    }).expect(422);
    expect(csv.body).toMatchObject(expected);
    expect(csv.body.error.details).toBeUndefined();
    expect(csv.body.data).toBeUndefined();
    const jobs = await db.select().from(dataExports).where(and(
      eq(dataExports.householdId, reader.householdId), eq(dataExports.dateRangeStart, date),
    ));
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ status: "failed", fileUrl: null, recordCount: null });
    const publications = await db.select({ id: auditLogs.id }).from(auditLogs).where(and(
      eq(auditLogs.entityType, "data_export"), eq(auditLogs.entityId, jobs[0].id),
    ));
    expect(publications).toEqual([]);

    await db.delete(transactions).where(eq(transactions.id, unknown.id));
    expect(await breakdown(reader, date, "category", { merchantId })).toMatchObject({
      total: money("9.00"), items: [{ entityId: category.categoryId, value: money("9.00"), percent: 100 }],
    });
  });

  it("checks every eligible merchant-group entry before ranking and selected CSV publication", async () => {
    const date = "2026-10-16";
    const selected = await createMerchant(reader, "Ranked USD merchant", "Ranked class");
    const second = await createMerchant(reader, "Other rated merchant", "Other rated class");
    const unknown = await createMerchant(reader, "Unselected legacy merchant", "Unselected class");
    const foreign = await createMerchant(peer, "Foreign selected identity", "Foreign class");
    const usd = await insertAccount(reader, { currency: "USD" });
    const hidden = await insertAccount(reader, { hideTransactions: true });
    const privateAccount = await insertAccount(reader, { ownerUserId: peer.userId, isPrivate: true });
    const retired = await insertAccount(reader, { deletedAt: new Date() });
    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date, validThrough: date,
    }).expect(201);
    await post(reader, "/api/transactions", {
      accountId: usd, date, type: "expense", name: "Rated split expense", amount: money("8.00", "USD"),
      idempotencyKey: randomUUID(), merchantId: second, splits: [
        { merchantId: selected, amount: money("6.00", "USD") },
        { amount: money("2.00", "USD") },
      ],
    }).expect(201);
    const legacy = { householdId: reader.householdId, accountId: readerAccount, ownerUserId: reader.userId,
      date, type: "expense" as const, name: "Unpriced legacy source", currency: null, amount: "1.00", merchantId: unknown };
    await db.insert(transactions).values([
      { ...legacy, accountId: hidden }, { ...legacy, accountId: retired },
      { ...legacy, accountId: privateAccount, ownerUserId: peer.userId },
      { ...legacy, isPrivate: true, ownerUserId: peer.userId },
      { ...legacy, type: "income" },
    ]);
    expect(await breakdown(reader, date, "merchant")).toMatchObject({
      total: money("20.00"),
      items: [{ entityId: selected, value: money("15.00") }, { entityId: second, value: money("5.00") }],
    });
    expect(await breakdown(reader, date, "merchantCategory")).toMatchObject({
      total: money("20.00"),
      items: [{ label: "Ranked class", value: money("15.00") }, { label: "Other rated class", value: money("5.00") }],
    });

    const csvRequest = { reportType: "spending", format: "csv", scope: "household", groupBy: "merchant",
      startDate: date, endDate: date, limit: 10 };
    const download = (id: string) => request(reader.app).get("/api/reports/exports/" + id + "?download=true").set(reader.headers);
    const selectedIds = [second, foreign, selected, second];
    const created = await post(reader, "/api/reports/exports", { ...csvRequest, merchantViewIds: selectedIds }).expect(200);
    expect(created.body.data).toMatchObject({ status: "completed", recordCount: 2 });
    const artifactId: string = created.body.data.id;
    const csv = await download(artifactId).expect(200).expect("Content-Type", /text\/csv/);
    expect(parse(csv.text, { columns: true })).toEqual([
      { groupBy: "merchant", label: "Other rated merchant", amount: "5.00", currency: "ZMW", percent: "25" },
      { groupBy: "merchant", label: "Ranked USD merchant", amount: "15.00", currency: "ZMW", percent: "75" },
    ]);
    const selectedOnly = await post(reader, "/api/reports/exports", {
      ...csvRequest, merchantViewIds: [selected], merchantViewPercentBase: "selected",
    }).expect(200);
    expect(selectedOnly.body.data).toMatchObject({ status: "completed", recordCount: 1 });
    const selectedCsv = await download(selectedOnly.body.data.id).expect(200);
    expect(parse(selectedCsv.text, { columns: true })).toEqual([
      { groupBy: "merchant", label: "Ranked USD merchant", amount: "15.00", currency: "ZMW", percent: "100" },
    ]);

    const [unpriced] = await db.insert(transactions).values(legacy).returning({ id: transactions.id });
    await db.insert(transactionSplits).values({ transactionId: unpriced.id, amount: "1.00", merchantId: unknown });
    const expectUnavailable = (response: request.Response) => {
      expect(response.body).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
      expect(response.body.error.details).toBeUndefined();
      expect(response.body.data).toBeUndefined();
    };
    for (const groupBy of ["merchant", "merchantCategory"]) {
      expectUnavailable(await request(reader.app).get("/api/reports/spending/breakdown").set(reader.headers)
        .query({ from: date, to: date, scope: "household", groupBy, limit: 1 }).expect(422));
    }
    for (const merchantViewIds of [[selected], []]) {
      expectUnavailable(await post(reader, "/api/reports/exports", { ...csvRequest, merchantViewIds }).expect(422));
    }
    const refusedDownload = await download(artifactId).expect(422);
    expectUnavailable(refusedDownload);
    expect(refusedDownload.headers["content-disposition"]).toBeUndefined();
    expect(refusedDownload.headers["content-type"]).toMatch(/application\/json/);
    const jobs = await db.select().from(dataExports).where(and(
      eq(dataExports.householdId, reader.householdId), eq(dataExports.dateRangeStart, date),
    ));
    const failed = jobs.filter(job => job.status === "failed");
    expect(jobs).toHaveLength(4);
    expect(failed).toEqual(Array.from({ length: 2 }, () => expect.objectContaining({ fileUrl: null, recordCount: null })));
    const publications = await db.select({ entityId: auditLogs.entityId, action: auditLogs.action }).from(auditLogs)
      .where(and(eq(auditLogs.entityType, "data_export"), inArray(auditLogs.entityId, jobs.map(job => job.id))));
    expect(publications.filter(entry => entry.entityId === artifactId).map(entry => entry.action).sort()).toEqual(["CREATE", "PROCESS"]);
    expect(publications.filter(entry => failed.some(job => job.id === entry.entityId))).toEqual([]);
  });

  it("requires rates only for eligible spending entries in JSON and CSV", async () => {
    const { rows: quotes } = await db.execute(sql`
      SELECT 1 FROM public.household_fx_rate_overrides
      WHERE household_id = ${reader.householdId}::uuid AND from_currency = ${unpricedCurrency} AND to_currency = 'ZMW'
        AND effective_date <= ${rateDay}::date AND valid_through >= ${rateDay}::date
      UNION ALL
      SELECT 1 FROM public.fx_rates
      WHERE from_currency = ${unpricedCurrency} AND to_currency = 'ZMW' AND date <= ${rateDay}::date
    `);
    expect(quotes).toEqual([]);
    const selectedMerchant = await createMerchant(reader, "Included split merchant", "Included class");
    const otherMerchant = await createMerchant(reader, "Separate split merchant", "Separate class");
    const selected = await createExpenseCategory(reader, "Included split category");
    const other = await createExpenseCategory(reader, "Separate split category");
    const usd = await insertAccount(reader, { currency: "USD" });
    const unpricedAccount = await insertAccount(reader, { currency: unpricedCurrency });
    await post(reader, "/api/investments/fx-rates", {
      fromCurrency: "USD", toCurrency: "ZMW", rate: "2.50", date: rateDay, validThrough: rateDay,
    }).expect(201);

    // The merchant selector follows the split, even when the parent points elsewhere.
    await post(reader, "/api/transactions", {
      accountId: usd, date: rateDay, type: "expense", name: "Synthetic converted expense",
      idempotencyKey: randomUUID(), merchantId: otherMerchant, amount: money("10.00", "USD"),
      splits: [
        { merchantId: selectedMerchant, categoryId: selected.categoryId, amount: money("3.00", "USD") },
        { merchantId: otherMerchant, categoryId: other.categoryId, amount: money("7.00", "USD") },
      ],
    }).expect(201);
    await post(reader, "/api/transactions", {
      accountId: unpricedAccount, date: rateDay, type: "expense", name: "Synthetic expense without a rate",
      idempotencyKey: randomUUID(), merchantId: selectedMerchant, amount: money("4.00", unpricedCurrency),
      splits: [{ merchantId: otherMerchant, categoryId: other.categoryId, amount: money("4.00", unpricedCurrency) }],
    }).expect(201);
    await post(reader, "/api/transactions", {
      accountId: unpricedAccount, date: rateDay, type: "income", name: "Synthetic income without a rate",
      idempotencyKey: randomUUID(), merchantId: selectedMerchant, amount: money("5.00", unpricedCurrency),
    }).expect(201);

    expect(await breakdown(reader, rateDay, "merchant", { merchantId: selectedMerchant })).toMatchObject({
      total: money("7.50"), items: [{ entityId: selectedMerchant, value: money("7.50"), percent: 100 }],
    });
    expect(await breakdown(reader, rateDay, "category", { categoryGroupId: selected.groupId })).toMatchObject({
      total: money("7.50"), items: [{ entityId: selected.categoryId, value: money("7.50"), percent: 100 }],
    });

    const csvRequest = {
      reportType: "spending", format: "csv", scope: "household", groupBy: "merchant",
      startDate: rateDay, endDate: rateDay,
    };
    const created = await post(reader, "/api/reports/exports", {
      ...csvRequest, merchantId: selectedMerchant,
    }).expect(200);
    expect(created.body.data).toMatchObject({ status: "completed", recordCount: 1 });
    const download = await request(reader.app).get(`/api/reports/exports/${created.body.data.id}?download=true`)
      .set(reader.headers).expect(200).expect("Content-Type", /text\/csv/);
    expect(parse(download.text, { columns: true })).toEqual([
      { groupBy: "merchant", label: "Included split merchant", amount: "7.50", currency: "ZMW", percent: "100" },
    ]);

    const missing = await request(reader.app).get("/api/reports/spending/breakdown").set(reader.headers)
      .query({ from: rateDay, to: rateDay, scope: "household", groupBy: "merchant", merchantId: otherMerchant })
      .expect(422);
    expect(missing.body).toMatchObject({
      success: false, error: { code: "MISSING_FX_RATE", details: { from: unpricedCurrency, to: "ZMW", date: rateDay } },
    });
    const failedExport = await post(reader, "/api/reports/exports", {
      ...csvRequest, merchantId: otherMerchant,
    }).expect(422);
    expect(failedExport.body).toEqual(missing.body);
    const grouped = await request(reader.app).get("/api/reports/spending/breakdown").set(reader.headers)
      .query({ from: rateDay, to: rateDay, scope: "household", groupBy: "merchantCategory" }).expect(422);
    expect(grouped.body).toEqual(missing.body);
    const selectedCsv = await post(reader, "/api/reports/exports", {
      ...csvRequest, limit: 10, merchantViewIds: [selectedMerchant],
    }).expect(422);
    expect(selectedCsv.body).toEqual(missing.body);
  });
});
