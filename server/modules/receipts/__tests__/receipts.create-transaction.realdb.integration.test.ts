/**
 * NEW-18: converting a receipt into a transaction must not charge twice, and must not accept
 * a negative amount. Real HTTP request against real Postgres; the receipt row is the only seed.
 */
import { randomUUID } from "node:crypto";
import { Client } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import { pendingReceipts, transactions, userPreferences } from "@shared/schema";
import { db, pool } from "../../../db";
import {
  createSignedHousehold, insertAccount, type SignedHousehold,
} from "../../../__tests__/signed-household-fixture";
import { optInToReceiptAutomation, qualifiedOcr } from "./receipt-automation.fixture";

let fx: SignedHousehold;

async function insertReceipt(): Promise<string> {
  const [row] = await db.insert(pendingReceipts).values({
    householdId: fx.householdId, uploadedBy: fx.userId, filename: `${randomUUID()}.png`,
    originalFilename: "synthetic-receipt.png", mimeType: "image/png", size: 1024, storagePath: `uploads/receipts/synthetic/${randomUUID()}.png`,
  }).returning({ id: pendingReceipts.id });
  return row.id;
}

const VENDOR = "Synthetic receipt vendor";

function convert(receiptId: string, accountId: string, amount: string, name = VENDOR, extras: Record<string, unknown> = {}) {
  return request(fx.app).post(`/api/receipts/${receiptId}/create-transaction`).set(fx.headers).send({
    accountId, name, amount, date: "2026-03-12", ...extras,
  });
}

function scan(receiptId: string, overrides: Record<string, unknown> = {}) {
  return request(fx.app).post(`/api/receipts/${receiptId}/ocr-results`).set(fx.headers).send({
    ...qualifiedOcr("25.00", "2026-03-12", fx.currency), merchantName: VENDOR, ...overrides,
  });
}

async function state(receiptId: string, accountId: string) {
  return {
    balance: (await pool.query("SELECT balance FROM accounts WHERE id=$1", [accountId])).rows[0].balance as string,
    postings: (await pool.query("SELECT id, amount, type, source FROM transactions WHERE account_id=$1 ORDER BY id", [accountId])).rows,
    receipt: (await pool.query("SELECT match_status, matched_transaction_id FROM pending_receipts WHERE id=$1", [receiptId])).rows[0],
    conversions: (await pool.query("SELECT transaction_id FROM receipt_conversion_records WHERE receipt_id=$1", [receiptId])).rows,
  };
}

async function receiptLinks(receiptId: string) {
  return (await pool.query(
    "SELECT id, household_id, user_id, details FROM audit_logs WHERE entity_type='receipt' AND entity_id=$1 AND action='LINK'",
    [receiptId])).rows;
}

// Side effects a conversion would leave. The receipt LINK audit is keyed by the receipt id.
// The transaction-create audit and the transaction.created outbox event are keyed by the
// new TRANSACTION id, so they are found by the test's account instead
// (TransactionCreateWriter: details.newValue.accountId, payload.accountId). The create
// audit's household_id is null for private rows, so that branch is not household-filtered.
async function conversionTrail(receiptId: string, accountId: string) {
  return {
    audits: (await pool.query(
      `SELECT id FROM audit_logs
        WHERE entity_id=$1 OR details::text LIKE '%' || $1 || '%'
           OR (entity_type='transaction' AND details->'newValue'->>'accountId'=$2)`,
      [receiptId, accountId])).rows,
    outbox: (await pool.query(
      `SELECT id FROM outbox_events
        WHERE household_id=$1 AND event_type='transaction.created' AND payload->>'accountId'=$2`,
      [fx.householdId, accountId])).rows,
  };
}

describe("NEW-18 receipt create-transaction (real Postgres)", () => {
  beforeAll(async () => {
    fx = await createSignedHousehold("new18-receipt");
  }, 30000);

  afterAll(async () => {
    // Conversion records are immutable evidence: only the household delete may remove them.
    if (fx) await fx.cleanup(undefined, true);
  });

  it("accepts any merchant name the scan can hold, and refuses a longer one before posting", async () => {
    const accountId = await insertAccount(fx);
    const longest = VENDOR.padEnd(255, "x");
    const refused = await convert(await insertReceipt(), accountId, "25.00", `${longest}x`);
    expect(refused.status).toBe(400);
    const receiptId = await insertReceipt();
    expect((await state(receiptId, accountId)).postings).toEqual([]);

    expect((await convert(receiptId, accountId, "25.00", longest)).status).toBe(201);
    expect((await state(receiptId, accountId)).postings).toHaveLength(1);
  });

  it.each([false, true])("charges once on replay and audits with the account audience (private account: %s)", async isPrivate => {
    const accountId = await insertAccount(fx, { isPrivate });
    const receiptId = await insertReceipt();

    const first = await convert(receiptId, accountId, "25.00");
    expect(first.status).toBe(201);
    const transactionId = first.body.data.transactionId as string;
    const posted = await state(receiptId, accountId);
    expect(posted.balance).toBe("75.00");
    expect(posted.postings).toEqual([{ id: transactionId, amount: "25.00", type: "expense", source: "receipt_scan" }]);
    expect(posted.receipt).toEqual({ match_status: "matched", matched_transaction_id: transactionId });
    expect(posted.conversions).toEqual([{ transaction_id: transactionId }]);
    const links = await receiptLinks(receiptId);
    expect(links).toMatchObject([{
      household_id: isPrivate ? null : fx.householdId, user_id: fx.userId, details: { transactionId, method: "create" },
    }]);

    const replay = await convert(receiptId, accountId, "25.00");
    expect(replay.status).toBe(200);
    expect(replay.body.data.transactionId).toBe(transactionId);
    expect(await state(receiptId, accountId)).toEqual(posted);

    const changed = await convert(receiptId, accountId, "30.00");
    expect(changed.status).toBe(409);
    expect(await state(receiptId, accountId)).toEqual(posted);
    expect(await receiptLinks(receiptId)).toEqual(links);
  });

  it("rolls back a private-account conversion when its receipt LINK audit fails", async () => {
    const accountId = await insertAccount(fx, { isPrivate: true });
    const receiptId = await insertReceipt();
    const before = await state(receiptId, accountId);
    const trail = await conversionTrail(receiptId, accountId);
    const query = Client.prototype.query;
    let insertedLink = false;
    const intercept = function (this: Client, ...args: unknown[]) {
      const command = args[0];
      const text = typeof command === "string" ? command
        : command && typeof command === "object" && "text" in command ? command.text : undefined;
      const values = args[1];
      if (typeof text === "string" && /^insert into "audit_logs"/i.test(text) &&
        Array.isArray(values) && values.includes(receiptId) && values.includes("LINK")) {
        return Promise.resolve(Reflect.apply(query, this, args)).then(() => {
          insertedLink = true;
          throw new Error("Synthetic receipt LINK audit failure");
        });
      }
      return Reflect.apply(query, this, args);
    };
    const spy = vi.spyOn(Client.prototype, "query").mockImplementation(intercept as typeof Client.prototype.query);
    try {
      await convert(receiptId, accountId, "25.00").expect(500);
    } finally {
      spy.mockRestore();
    }
    expect(insertedLink).toBe(true);
    expect(await state(receiptId, accountId)).toEqual(before);
    expect(await conversionTrail(receiptId, accountId)).toEqual(trail);
    expect(await receiptLinks(receiptId)).toEqual([]);
  });

  it("serializes two concurrent conversions of one receipt: exactly one posting wins, the other gets 409", async () => {
    const accountId = await insertAccount(fx);
    const receiptId = await insertReceipt();

    const responses = await Promise.all([convert(receiptId, accountId, "10.00"), convert(receiptId, accountId, "20.00")]);

    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    const after = await state(receiptId, accountId);
    expect(after.postings).toHaveLength(1);
    expect(after.conversions).toHaveLength(1);
    const winner = responses.find(response => response.status === 201)!;
    expect(after.postings[0].id).toBe(winner.body.data.transactionId);
    // Charged exactly once: 100.00 less the winning amount, never less both.
    expect(after.balance).toBe(after.postings[0].amount === "10.00" ? "90.00" : "80.00");
  });

  it("refuses a negative amount with 400 at the route and changes nothing", async () => {
    const accountId = await insertAccount(fx);
    const receiptId = await insertReceipt();
    const before = await state(receiptId, accountId);

    const res = await convert(receiptId, accountId, "-25.00");

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(await state(receiptId, accountId)).toEqual(before);
    expect(before.balance).toBe("100.00");
    expect(before.postings).toEqual([]);
  });

  it("refuses a zero amount with 400 from the conversion normaliser and writes nothing", async () => {
    const accountId = await insertAccount(fx);
    const receiptId = await insertReceipt();
    const before = await state(receiptId, accountId);
    const trailBefore = await conversionTrail(receiptId, accountId);
    expect(trailBefore).toEqual({ audits: [], outbox: [] });

    // "0.00" passes the route's format regex; receiptRequestHash refuses it before any write.
    const res = await convert(receiptId, accountId, "0.00");

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe("VALIDATION_ERROR");
    expect(res.body.error.message).toBe("Receipt amount must be positive");
    expect(res.body.error.fields).toEqual([]);
    const after = await state(receiptId, accountId);
    expect(after).toEqual(before);
    expect(after.balance).toBe("100.00");
    expect(after.postings).toEqual([]);
    expect(after.receipt).toEqual({ match_status: "pending", matched_transaction_id: null });
    expect(after.conversions).toEqual([]);
    expect(await conversionTrail(receiptId, accountId)).toEqual(trailBefore);
  });

  it("withholds old unmarked OCR conversion and allows an explicit correction in the proven denomination", async () => {
    const accountId = await insertAccount(fx);
    const foreignAccount = await insertAccount({ ...fx, currency: "ZMW" });
    const receiptId = await insertReceipt();
    const draft = await scan(receiptId, { allowAutomaticMatch: undefined, currency: "ZMW" }).expect(200);
    expect(draft.body.data).toMatchObject({ autoMatched: false });
    expect(draft.body.data).not.toHaveProperty("canAutoCreate");
    const detail = await request(fx.app).get(`/api/receipts/${receiptId}`).set(fx.headers).expect(200);
    expect(detail.body.data.ocrData.currency).toBe(fx.currency);
    expect(detail.body.data.ocrData).not.toHaveProperty("explicitReceiptCurrency");
    const before = await state(receiptId, accountId);
    const trail = await conversionTrail(receiptId, accountId);
    const foreignBefore = await state(receiptId, foreignAccount);
    await convert(receiptId, accountId, "25.00").expect(400);
    await convert(receiptId, foreignAccount, "27.00", VENDOR, { receiptAction: "reviewed" }).expect(400);
    expect(await state(receiptId, accountId)).toEqual(before);
    expect(await state(receiptId, foreignAccount)).toEqual(foreignBefore);
    expect(await conversionTrail(receiptId, accountId)).toEqual(trail);
    await convert(receiptId, accountId, "27.00", VENDOR, { receiptAction: "reviewed" }).expect(201);
    expect((await state(receiptId, accountId)).balance).toBe("73.00");
  });

  it("holds conflicting printed totals from matching and automatic conversion despite eligible preferences", async () => {
    const accountId = await insertAccount(fx);
    const receiptId = await insertReceipt();
    const transactionId = randomUUID();
    const date = "2026-04-06";
    await optInToReceiptAutomation(fx.userId);
    await db.insert(transactions).values({ id: transactionId, accountId, householdId: fx.householdId, ownerUserId: fx.userId,
      amount: "45.50", currency: fx.currency, date, name: VENDOR, type: "expense" });
    const before = await state(receiptId, accountId);
    const refused = await scan(receiptId, { date, amount: "45.50",
      rawText: `TOTAL ${fx.currency} 45.50\nGRANDTOTAL ${fx.currency} 80.00` }).expect(200);
    expect(refused.body.data).toMatchObject({ ocrStored: true, autoMatched: false });
    expect(refused.body.data).not.toHaveProperty("receiptScanId");
    expect(refused.body.data).not.toHaveProperty("canAutoCreate");
    expect(await state(receiptId, accountId)).toEqual(before);
    const trail = await conversionTrail(receiptId, accountId);
    expect(trail.audits).toHaveLength(1);
    expect(trail.outbox).toEqual([]);
    await convert(receiptId, accountId, "45.50", VENDOR, {
      date, receiptAction: "automatic", receiptCurrency: fx.currency, receiptScanId: randomUUID(),
    }).expect(400);
    expect(await state(receiptId, accountId)).toEqual(before);
    expect(await conversionTrail(receiptId, accountId)).toEqual(trail);
  });

  it("binds automatic creation to the cleared scan, current consent, intended terms and absence of matching expenses", async () => {
    const accountId = await insertAccount(fx);
    const receiptId = await insertReceipt();
    const date = "2026-04-07";
    const scanCandidate = (overrides: Record<string, unknown> = {}) => scan(receiptId, { date, ...overrides });
    const createCandidate = (amount = "25.00", name = VENDOR, extras: Record<string, unknown> = {}) =>
      convert(receiptId, accountId, amount, name, { date, ...extras });
    await optInToReceiptAutomation(fx.userId, 90);

    const low = await scanCandidate({ confidence: 89.999 }).expect(200);
    expect(low.body.data).not.toHaveProperty("canAutoCreate");
    const initial = await scanCandidate().expect(200);
    expect(initial.body.data).toMatchObject({ canAutoCreate: true, receiptScanId: expect.any(String) });
    const current = await scanCandidate().expect(200);
    expect(current.body.data.receiptScanId).not.toBe(initial.body.data.receiptScanId);
    const intent = { receiptAction: "automatic", receiptCurrency: fx.currency, receiptScanId: current.body.data.receiptScanId };
    const before = await state(receiptId, accountId);
    const trail = await conversionTrail(receiptId, accountId);
    await createCandidate("25.00", VENDOR, { ...intent, receiptScanId: initial.body.data.receiptScanId }).expect(400);
    await createCandidate("24.99", VENDOR, intent).expect(400);
    await createCandidate("25.00", "Edited merchant", intent).expect(400);
    await db.update(userPreferences).set({ requireOcrReview: true }).where(eq(userPreferences.userId, fx.userId));
    await createCandidate("25.00", VENDOR, intent).expect(400);
    expect(await state(receiptId, accountId)).toEqual(before);
    expect(await conversionTrail(receiptId, accountId)).toEqual(trail);
    await optInToReceiptAutomation(fx.userId, 90);

    const postingId = randomUUID();
    await db.insert(transactions).values({ id: postingId, accountId, householdId: fx.householdId, ownerUserId: fx.userId,
      amount: "25.00", currency: fx.currency, date, name: "Renamed expense", type: "expense" });
    const withExisting = await state(receiptId, accountId);
    await createCandidate("25.00", VENDOR, intent).expect(400);
    expect(await state(receiptId, accountId)).toEqual(withExisting);
    expect(await conversionTrail(receiptId, accountId)).toEqual(trail);
    await db.delete(transactions).where(eq(transactions.id, postingId));

    const made = await createCandidate("25.00", VENDOR, intent).expect(201);
    const after = await state(receiptId, accountId);
    expect(after.balance).toBe("75.00");
    expect(after.postings).toHaveLength(1);
    expect(after.conversions).toEqual([{ transaction_id: made.body.data.transactionId }]);
    await db.update(userPreferences).set({ autoCreateFromReceipt: false }).where(eq(userPreferences.userId, fx.userId));
    const replay = await createCandidate().expect(200);
    expect(replay.body.data.transactionId).toBe(made.body.data.transactionId);
    expect(await state(receiptId, accountId)).toEqual(after);
  });
});
