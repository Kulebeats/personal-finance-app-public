/**
 * FIN-16: a receipt match audits the link and any transaction change it makes,
 * in the same database transaction (Rule 9). NEW-32 covers explicit retry misses.
 * REAL HTTP, REAL DB.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { merchants, outboxEvents, pendingReceipts, transactions, userPreferences, type OcrExtractedData } from "@shared/schema";
import { db, pool } from "../../../db";
import { receiptService } from "../../../services/ReceiptService";
import { receiptRepository } from "../../../repositories/ReceiptRepository";
import { MAX_MATCH_ATTEMPTS } from "../../../services/receipt/matching";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { optInToReceiptAutomation, qualifiedOcr, queuedOcr } from "./receipt-automation.fixture";

const MERCHANT_NAME = "Receipt Audit Merchant";
const BANK_NAME = "raw bank text 0042";
const signed = (call: request.Test, role: "owner" | "member" | "view_only" = "owner") => {
  const actor = actors.get(role)!;
  return call.set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
};

let merchantId: string;
let receiptId: string;
let transactionId: string;

async function clean() {
  // Private scheduler audits have no household or user FK. Use fixture IDs while the rows exist.
  await pool.query(`delete from audit_logs where household_id=$1
    or (entity_type='transaction' and entity_id in (select id from transactions where household_id=$1))
    or (entity_type='receipt' and entity_id in (select id from pending_receipts where household_id=$1))`, [a]);
  await pool.query("delete from receipt_conversion_records where household_id=$1", [a]);
  await db.delete(pendingReceipts).where(eq(pendingReceipts.householdId, a));
  await db.delete(transactions).where(eq(transactions.householdId, a));
  await db.delete(merchants).where(eq(merchants.householdId, a));
  await db.delete(outboxEvents).where(eq(outboxEvents.householdId, a));
}

async function seed(
  ocrMerchant: string | undefined, uploader: "owner" | "member" = "owner",
  posting?: { accountId?: string; isPrivate?: boolean },
) {
  merchantId = randomUUID(); receiptId = randomUUID(); transactionId = randomUUID();
  await db.insert(merchants).values({ id: merchantId, householdId: a, name: MERCHANT_NAME });
  await db.insert(transactions).values({
    id: transactionId, householdId: a, accountId: ids.sharedAccount, ownerUserId: actors.get("owner")!.id,
    date: "2026-11-10", name: BANK_NAME, amount: "25.00", currency: "ZMW", type: "expense", isPrivate: false, ...posting,
  });
  await db.insert(pendingReceipts).values({
    id: receiptId, householdId: a, uploadedBy: actors.get(uploader)!.id, filename: "r.png", originalFilename: "r.png",
    mimeType: "image/png", size: 10, storagePath: `receipts/${receiptId}.png`, ocrStatus: "completed",
    ocrData: { merchantName: ocrMerchant, amount: "25.00" },
  });
}

const auditRows = async (entityType: string, entityId: string) =>
  (await pool.query("select * from audit_logs where entity_type=$1 and entity_id=$2 order by created_at, id", [entityType, entityId])).rows;

const seededAt = new Date("2026-01-02T00:00:00.000Z");
// Keep these rows out of queue scans in other tests.
const scheduledLater = new Date("2100-01-01T00:00:00.000Z");
const unmatchedOcr = {
  amount: "9876.54", date: "2026-11-03", merchantName: "Synthetic unmatched merchant",
  rawText: "Synthetic raw receipt text",
};
const unmatchedResponse = { success: true, data: { matched: false, transactionId: null } };
const retry = (id: string, role: "owner" | "member" | "view_only" = "member") =>
  signed(request(app).post("/api/receipts/" + id + "/retry-match"), role);

async function seedRetryReceipt(ocrData: OcrExtractedData | null, fields?: Partial<Pick<
  typeof pendingReceipts.$inferInsert, "matchStatus" | "matchedTransactionId" | "matchAttempts" | "ocrErrorMessage" |
  "uploadedBy" | "ocrConfidence"
>>) {
  const id = randomUUID();
  await db.insert(pendingReceipts).values({
    id, householdId: a, uploadedBy: actors.get("owner")!.id,
    filename: "synthetic-retry.png", originalFilename: "synthetic-retry-original.png",
    mimeType: "image/png", size: 10, storagePath: "receipts/" + id + ".png",
    ocrStatus: ocrData === null ? "pending" : "completed", ocrData,
    lastMatchAttempt: seededAt, nextMatchAt: scheduledLater, updatedAt: seededAt, ...fields,
  });
  return id;
}

async function storedReceipt(id: string) {
  const [row] = await db.select().from(pendingReceipts)
    .where(and(eq(pendingReceipts.householdId, a), eq(pendingReceipts.id, id)));
  if (!row) throw new Error("Missing synthetic receipt");
  return row;
}

async function refuseAuditInsert(
  rows: Array<{ entityType: "receipt" | "transaction"; id: string; action: "LINK" | "UPDATE" }>,
  run: () => Promise<void>,
) {
  const trigger = "block_receipt_audit_" + randomUUID().replaceAll("-", "");
  // The trigger targets only generated fixture IDs and these fixed audit kinds.
  const matches = rows.map(({ entityType, id, action }) =>
    "(new.entity_type = '" + entityType + "' and new.entity_id = '" + id + "'::uuid and new.action = '" + action + "')",
  ).join(" or ");
  try {
    await pool.query("create function " + trigger + "() returns trigger language plpgsql as $$ " +
      "begin raise exception 'synthetic receipt audit refusal'; end; $$");
    await pool.query("create trigger " + trigger + " before insert on audit_logs for each row " +
      "when ((new.household_id = '" + a + "'::uuid or new.household_id is null) and (" + matches + ")) execute function " + trigger + "()");
    await run();
  } finally {
    await pool.query("drop trigger if exists " + trigger + " on audit_logs");
    await pool.query("drop function if exists " + trigger + "()");
  }
}

describe("FIN-16 and NEW-32 receipt match audit (real HTTP/DB)", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => { await clean(); await reset(); });
  afterAll(async () => {
    await clean();
    await stop();
  });

  it("audits the merchant/name change the match made to the transaction, with the receipt id", async () => {
    await seed(MERCHANT_NAME);
    await signed(request(app).post(`/api/receipts/${receiptId}/match`)).send({ transactionId }).expect(200);

    const [row, ...rest] = await auditRows("transaction", transactionId);
    expect(rest).toHaveLength(0);
    expect(row.action).toBe("UPDATE");
    expect(row.household_id).toBe(a);
    expect(row.user_id).toBe(actors.get("owner")!.id);
    expect(row.details.receiptId).toBe(receiptId);
    expect(row.details.changes.merchantId).toEqual({ before: null, after: merchantId });
    expect(row.details.changes.name).toEqual({ before: "raw bank text 0042", after: MERCHANT_NAME });
    expect(Object.keys(row.details.changes).sort()).toEqual(["merchantId", "name"]);

    const events = await pool.query(
      "select 1 from outbox_events where aggregate_id=$1 and event_type='transaction.updated'", [transactionId]);
    expect(events.rowCount).toBe(1);
  });

  it.each([
    { purchase: "shared posting", privatePosting: false, privateAccount: false },
    { purchase: "private posting", privatePosting: true, privateAccount: false },
    { purchase: "posting on a private account", privatePosting: false, privateAccount: true },
  ])("writes one signed receipt LINK for a $purchase with the purchase audience", async ({ privatePosting, privateAccount }) => {
    await seed(undefined, "member", {
      isPrivate: privatePosting, accountId: privateAccount ? ids.privateAccount : ids.sharedAccount,
    });
    await signed(request(app).post(`/api/receipts/${receiptId}/match`)).send({ transactionId }).expect(200);

    expect(await storedReceipt(receiptId)).toMatchObject({ matchStatus: "matched", matchedTransactionId: transactionId });
    expect(await auditRows("receipt", receiptId)).toMatchObject([{
      action: "LINK", household_id: privatePosting || privateAccount ? null : a,
      user_id: actors.get("owner")!.id, details: { transactionId },
    }]);
    // Nothing about the transaction changed, so no transaction UPDATE row.
    expect(await auditRows("transaction", transactionId)).toHaveLength(0);
  });

  it.each([false, true])("writes one signed LINK and one OCR UPDATE on an automatic match (private: %s)", async isPrivate => {
    await seed(undefined, "owner", { isPrivate });
    const ownerId = actors.get("owner")!.id;
    await optInToReceiptAutomation(ownerId);
    const response = await signed(request(app).post(`/api/receipts/${receiptId}/ocr-results`))
      .send({ ...qualifiedOcr("25.00", "2026-11-10"), merchantName: BANK_NAME }).expect(200);
    expect(response.body.data).toMatchObject({ autoMatched: true, matchedTransactionId: transactionId });
    const audits = await auditRows("receipt", receiptId);
    expect(audits.map(row => row.action).sort()).toEqual(["LINK", "UPDATE"]);
    expect(audits.find(row => row.action === "LINK")).toMatchObject({
      household_id: isPrivate ? null : a, user_id: ownerId, details: { transactionId, method: "auto" },
    });
    expect(audits.find(row => row.action === "UPDATE")).toMatchObject({ household_id: a, user_id: ownerId });
  });

  it.each(["wrong merchant", "multiple exact expenses"])("withholds after-OCR and explicit retry effects for %s", async reason => {
    await seed(MERCHANT_NAME);
    await optInToReceiptAutomation(actors.get("owner")!.id);
    if (reason === "multiple exact expenses") {
      await db.update(transactions).set({ name: MERCHANT_NAME }).where(eq(transactions.id, transactionId));
      await db.insert(transactions).values({ householdId: a, accountId: ids.sharedAccount,
        date: "2026-11-10", name: MERCHANT_NAME, amount: "25.00", currency: "ZMW", type: "expense", isPrivate: false });
    }
    const before = await db.select().from(transactions).where(eq(transactions.householdId, a)).orderBy(transactions.id);
    const result = await signed(request(app).post(`/api/receipts/${receiptId}/ocr-results`))
      .send({ ...qualifiedOcr("25.00", "2026-11-10"), merchantName: MERCHANT_NAME }).expect(200);
    expect(result.body.data).toMatchObject({ autoMatched: false });
    expect(result.body.data).not.toHaveProperty("canAutoCreate");
    expect(result.body.data).not.toHaveProperty("receiptScanId");
    expect((await retry(receiptId, "owner").expect(200)).body).toEqual(unmatchedResponse);
    expect(await storedReceipt(receiptId)).toMatchObject({ matchedTransactionId: null, matchAttempts: 0, matchStatus: "no_match" });
    expect(await db.select().from(transactions).where(eq(transactions.householdId, a)).orderBy(transactions.id)).toEqual(before);
    expect((await auditRows("receipt", receiptId)).map(row => row.action)).toEqual(["UPDATE"]);
    expect(await pool.query("select 1 from transaction_tags where transaction_id=$1", [transactionId]))
      .toMatchObject({ rowCount: 0 });
  });

  it("holds a signed non-uploader scan and allows a selected same-currency link after review", async () => {
    await seed(undefined);
    await optInToReceiptAutomation(actors.get("owner")!.id);
    await optInToReceiptAutomation(actors.get("member")!.id);
    const result = await signed(request(app).post(`/api/receipts/${receiptId}/ocr-results`), "member")
      .send({ ...qualifiedOcr("25.00", "2026-11-10"), merchantName: BANK_NAME }).expect(200);
    expect(result.body.data).toMatchObject({ autoMatched: false });
    expect(result.body.data).not.toHaveProperty("canAutoCreate");
    expect(await storedReceipt(receiptId)).toMatchObject({ matchedTransactionId: null, matchAttempts: 0 });
    const manual = () => signed(request(app).post(`/api/receipts/${receiptId}/match`), "member")
      .send({ transactionId, skipAmountValidation: true });
    await db.update(transactions).set({ currency: "USD" }).where(eq(transactions.id, transactionId));
    await manual().expect(400);
    expect((await auditRows("receipt", receiptId)).map(row => row.action)).toEqual(["UPDATE"]);
    await db.update(transactions).set({ currency: "ZMW" }).where(eq(transactions.id, transactionId));
    await manual().expect(200);
    expect(await storedReceipt(receiptId)).toMatchObject({ matchedTransactionId: transactionId });
  });

  it("checks consent again after choosing an eligible transaction", async () => {
    await seed(undefined);
    const ownerId = actors.get("owner")!.id;
    await optInToReceiptAutomation(ownerId);
    const search = receiptRepository.findTransactionsForMatch.bind(receiptRepository);
    const cut = vi.spyOn(receiptRepository, "findTransactionsForMatch").mockImplementationOnce(async (...args) => {
      const candidates = await search(...args);
      expect(candidates.map(row => row.id)).toContain(transactionId);
      await db.update(userPreferences).set({ requireOcrReview: true }).where(eq(userPreferences.userId, ownerId));
      return candidates;
    });
    try {
      const result = await signed(request(app).post(`/api/receipts/${receiptId}/ocr-results`))
        .send({ ...qualifiedOcr("25.00", "2026-11-10"), merchantName: BANK_NAME }).expect(200);
      expect(cut).toHaveBeenCalledOnce();
      expect(result.body.data).toMatchObject({ autoMatched: false });
      expect(result.body.data).not.toHaveProperty("canAutoCreate");
      expect(await storedReceipt(receiptId)).toMatchObject({ matchedTransactionId: null, matchAttempts: 0 });
      expect((await auditRows("receipt", receiptId)).map(row => row.action)).toEqual(["UPDATE"]);
    } finally {
      cut.mockRestore();
    }
  });

  it("attributes the matching queue's LINK to the scheduler, with no human actor", async () => {
    await seed(undefined);
    await optInToReceiptAutomation(actors.get("owner")!.id);
    await db.update(pendingReceipts).set({ nextMatchAt: new Date(0), ocrConfidence: "90.00",
      ocrData: { ...queuedOcr("25.00", "2026-11-10"), merchantName: BANK_NAME } }).where(eq(pendingReceipts.id, receiptId));
    await receiptService.processMatchingQueue();
    const audits = await auditRows("receipt", receiptId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "LINK",
      user_id: null,
      household_id: a,
      details: { transactionId, source: "receipts.match" },
    });
  });

  it.each([false, true])("attributes a queued merchant correction to the scheduler (private: %s)", async isPrivate => {
    await seed(MERCHANT_NAME);
    await optInToReceiptAutomation(actors.get("owner")!.id);
    await db.update(transactions).set({ name: MERCHANT_NAME.toUpperCase(), isPrivate }).where(eq(transactions.id, transactionId));
    await db.update(pendingReceipts).set({
      ocrData: { ...queuedOcr("25.00", "2026-11-10"), merchantName: MERCHANT_NAME },
      ocrConfidence: "90.00",
      nextMatchAt: new Date(0),
    }).where(eq(pendingReceipts.id, receiptId));
    await receiptService.processMatchingQueue();
    const audits = await auditRows("transaction", transactionId);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "UPDATE",
      user_id: null,
      household_id: isPrivate ? null : a,
      details: { receiptId, source: "receipts.match" },
    });
    expect(await auditRows("receipt", receiptId)).toMatchObject([{
      action: "LINK", user_id: null, household_id: isPrivate ? null : a,
      details: { transactionId, source: "receipts.match" },
    }]);
  });

  it.each(["transaction audit", "private link audit"] as const)("rolls the match back when its %s fails", async refused => {
    await seed(MERCHANT_NAME, "owner", { isPrivate: refused === "private link audit" });
    await refuseAuditInsert(refused === "private link audit"
      ? [{ entityType: "receipt", id: receiptId, action: "LINK" }]
      : [{ entityType: "transaction", id: transactionId, action: "UPDATE" }], async () => {
      const res = await signed(request(app).post("/api/receipts/" + receiptId + "/match")).send({ transactionId });
      expect(res.status).toBeGreaterThanOrEqual(500);
      const [receipt] = await db.select().from(pendingReceipts).where(eq(pendingReceipts.id, receiptId));
      expect(receipt.matchStatus).not.toBe("matched");
      expect(receipt.matchedTransactionId).toBeNull();
      const [transaction] = await db.select().from(transactions).where(eq(transactions.id, transactionId));
      expect(transaction.merchantId).toBeNull();
      expect(transaction.name).toBe("raw bank text 0042");
      expect(await auditRows("receipt", receiptId)).toEqual([]);
      expect(await auditRows("transaction", transactionId)).toEqual([]);
    });
  });

  it("rolls back an explicit signed retry miss if its audit is refused, then commits one minimal UPDATE", async () => {
    // This amount and date exclude the shared and private postings seeded by reset().
    const id = await seedRetryReceipt(unmatchedOcr);
    const before = await storedReceipt(id);
    await refuseAuditInsert([{ entityType: "receipt", id, action: "UPDATE" }], async () => {
      const refused = await retry(id).expect(500);
      expect(refused.body).toMatchObject({ success: false, error: { code: "INTERNAL_ERROR" } });
      expect(await storedReceipt(id)).toEqual(before);
      expect(await auditRows("receipt", id)).toEqual([]);
    });

    expect((await retry(id).expect(200)).body).toEqual(unmatchedResponse);
    const after = await storedReceipt(id);
    expect(after).toEqual({
      ...before, matchAttempts: 1, lastMatchAttempt: expect.any(Date), nextMatchAt: expect.any(Date),
      updatedAt: expect.any(Date),
    });
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    expect(after.lastMatchAttempt!.getTime()).toBeGreaterThan(seededAt.getTime());
    expect(after.nextMatchAt!.getTime()).toBeGreaterThan(after.lastMatchAttempt!.getTime());

    const audits = await auditRows("receipt", id);
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "UPDATE", household_id: a, user_id: actors.get("member")!.id, entity_id: id,
    });
    expect(audits[0].details).toEqual({
      operation: "retryMatch",
      oldValue: { matchStatus: "pending", matchAttempts: 0 },
      newValue: { matchStatus: "pending", matchAttempts: 1 },
      changes: { matchAttempts: { from: 0, to: 1 } },
    });
    const { rows: [network] } = await pool.query<{ ip: string }>(
      "select host(ip_address) as ip from audit_logs where entity_type='receipt' and entity_id=$1", [id],
    );
    expect(["127.0.0.1", "::1", "::ffff:127.0.0.1"]).toContain(network?.ip);
  });

  it("audits the final explicit unmatched attempt as a single status and count transition", async () => {
    const id = await seedRetryReceipt(unmatchedOcr, { matchAttempts: MAX_MATCH_ATTEMPTS - 1 });
    const before = await storedReceipt(id);

    expect((await retry(id).expect(200)).body).toEqual(unmatchedResponse);
    expect(await storedReceipt(id)).toEqual({
      ...before, matchStatus: "no_match", matchAttempts: MAX_MATCH_ATTEMPTS,
      lastMatchAttempt: expect.any(Date), updatedAt: expect.any(Date),
    });
    expect(await auditRows("receipt", id)).toMatchObject([{
      action: "UPDATE", household_id: a, user_id: actors.get("member")!.id,
      details: {
        operation: "retryMatch", oldValue: { matchStatus: "pending", matchAttempts: MAX_MATCH_ATTEMPTS - 1 },
        newValue: { matchStatus: "no_match", matchAttempts: MAX_MATCH_ATTEMPTS },
      },
    }]);
  });

  it("audits the first insufficient-OCR retry without incrementing or rescheduling an attempt", async () => {
    const id = await seedRetryReceipt({ merchantName: "Synthetic merchant without amount or date" }, {
      matchAttempts: 2,
    });
    const before = await storedReceipt(id);

    expect((await retry(id).expect(200)).body).toEqual(unmatchedResponse);
    expect(await storedReceipt(id)).toEqual({
      ...before, matchStatus: "no_match",
      ocrErrorMessage: "Insufficient data for matching (need amount or date)",
      updatedAt: expect.any(Date),
    });
    const audits = await auditRows("receipt", id);
    expect(audits).toMatchObject([{ action: "UPDATE", household_id: a, user_id: actors.get("member")!.id }]);
    expect(audits[0].details).toEqual({
      operation: "retryMatch",
      oldValue: { matchStatus: "pending", matchAttempts: 2 },
      newValue: { matchStatus: "no_match", matchAttempts: 2 },
      changes: { matchStatus: { from: "pending", to: "no_match" } },
    });
  });

  it("keeps an already identical insufficient-OCR retry unchanged, including updatedAt", async () => {
    const id = await seedRetryReceipt({ merchantName: "Synthetic merchant without amount or date" }, {
      matchStatus: "no_match",
      matchAttempts: 2,
      ocrErrorMessage: "Insufficient data for matching (need amount or date)",
    });
    const before = await storedReceipt(id);
    const version = async () => (await pool.query<{ version: string }>(
      "select xmin::text as version from pending_receipts where id=$1 and household_id=$2", [id, a],
    )).rows;
    const beforeVersion = await version();
    expect(beforeVersion).toHaveLength(1);

    for (let attempt = 0; attempt < 2; attempt++) {
      expect((await retry(id).expect(200)).body).toEqual(unmatchedResponse);
      expect(await storedReceipt(id)).toEqual(before);
      expect(await version()).toEqual(beforeVersion);
      expect(await auditRows("receipt", id)).toEqual([]);
    }
  });

  it("keeps denied, hidden, already matched and no-OCR retries free of receipt writes", async () => {
    const hidden = await seedRetryReceipt(unmatchedOcr, {
      matchedTransactionId: ids.privateTx, matchStatus: "matched",
    });
    const noOcr = await seedRetryReceipt(null);
    const untouched = await Promise.all([storedReceipt(hidden), storedReceipt(noOcr)]);

    const denied = await retry(noOcr, "view_only").expect(403);
    expect(denied.body.error.code).toBe("FORBIDDEN");
    const missing = {
      success: false, error: { code: "NOT_FOUND", message: "Receipt not found", timestamp: expect.any(String) },
    };
    expect((await retry(hidden).expect(404)).body).toEqual(missing);
    expect((await retry(randomUUID()).expect(404)).body).toEqual(missing);
    expect((await retry(hidden, "owner").expect(200)).body).toEqual(unmatchedResponse);
    expect((await retry(noOcr).expect(200)).body).toEqual(unmatchedResponse);
    expect(await Promise.all([storedReceipt(hidden), storedReceipt(noOcr)])).toEqual(untouched);
    expect(await Promise.all([auditRows("receipt", hidden), auditRows("receipt", noOcr)])).toEqual([[], []]);
  });

  it("keeps a successful explicit Retry on the existing LINK audit path", async () => {
    await seed(undefined, "member");
    await optInToReceiptAutomation(actors.get("member")!.id);
    await db.update(pendingReceipts).set({ ocrData: { ...queuedOcr("25.00", "2026-11-10"), merchantName: BANK_NAME }, ocrConfidence: "90.00" })
      .where(eq(pendingReceipts.id, receiptId));

    expect((await retry(receiptId).expect(200)).body).toEqual({
      success: true, data: { matched: true, transactionId },
    });
    expect(await storedReceipt(receiptId)).toMatchObject({ matchStatus: "matched", matchedTransactionId: transactionId });
    expect(await auditRows("receipt", receiptId)).toMatchObject([{
      action: "LINK", household_id: a, user_id: actors.get("member")!.id, details: { transactionId },
    }]);
  });

  it("keeps unmatched after-OCR and queue attempts on their existing paths", async () => {
    const signedOcr = await seedRetryReceipt(null, { uploadedBy: actors.get("member")!.id });
    const queue = await seedRetryReceipt(queuedOcr("9876.54", "2026-11-03"), { ocrConfidence: "90.00" });
    await optInToReceiptAutomation(actors.get("member")!.id);
    await optInToReceiptAutomation(actors.get("owner")!.id);

    const ocr = await signed(request(app).post("/api/receipts/" + signedOcr + "/ocr-results"), "member")
      .send({ ...unmatchedOcr, ...qualifiedOcr("9876.54", "2026-11-03") }).expect(200);
    expect(ocr.body.data).toMatchObject({ ocrStored: true, autoMatched: false });
    expect(await storedReceipt(signedOcr)).toMatchObject({ matchAttempts: 1, matchStatus: "pending" });
    expect(await auditRows("receipt", signedOcr)).toMatchObject([{
      action: "UPDATE", user_id: actors.get("member")!.id, details: { newValue: { ocrStatus: "completed" } },
    }]);

    // Use the queue's actual per-receipt callback without scanning other fixtures' due rows.
    await expect(receiptService.attemptMatch(queue, a, undefined, "queue")).resolves.toEqual({ matched: false });
    expect(await storedReceipt(queue)).toMatchObject({ matchAttempts: 1, matchStatus: "pending" });
    expect(await auditRows("receipt", queue)).toEqual([]);
  });
});
