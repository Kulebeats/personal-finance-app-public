/**
 * A-02: a "CSV wins" (prioritize_csv) import removes only ledger rows the member
 * reviewed. The preview lists every row the overwrite would remove; execute is
 * bound to that set (ids and versions) and refuses with a 409, writing nothing,
 * when a row was added or changed after the preview.
 *
 * Real HTTP against real Postgres. Synthetic data only.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { db, pool } from "../../db";
import {
  accounts, auditLogs, householdMembers, households, merchants, outboxEvents, transactions, users,
} from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { hashPassword } from "../../auth";

interface Removal { id: string; date: string; name: string; type: string; amount: { amount: string; currency: string }; version: string }
type StatementRow = { Date: string; Amount: string; Merchant: string };

const householdId = randomUUID();
const userId = randomUUID();
const currency = "USD";
const mapping = { date: "Date", amount: "Amount", merchant: "Merchant" };
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie: string;

const auth = (req: request.Test) => req.set("Cookie", cookie).set("X-Capital-Subject", userId).set("X-Capital-Household", householdId);
const body = (targetAccountId: string, rows: StatementRow[]) =>
  ({ targetAccountId, strategy: "prioritize_csv", mapping, categoryMapping: {}, dateFormat: "auto", rows });

async function preview(accountId: string, rows: StatementRow[]): Promise<Removal[]> {
  const res = await auth(request(app).post("/api/import/preview")).send(body(accountId, rows)).expect(200);
  return res.body.removals;
}

const execute = (accountId: string, rows: StatementRow[], reviewed?: Removal[]) =>
  auth(request(app).post("/api/import/execute")).send({ ...body(accountId, rows),
    ...(reviewed && { reviewedRemovals: reviewed.map(({ id, version }) => ({ id, version })) }) });

async function newAccount() {
  const [account] = await db.insert(accounts).values({ householdId, ownerUserId: userId, name: "Synthetic A-02 cheque",
    type: "checking", isAsset: true, currency, balance: "500.00", initialBalance: "500.00" }).returning();
  return account.id;
}

async function postManual(accountId: string, date: string, name: string, amount: string): Promise<string> {
  const res = await auth(request(app).post("/api/transactions")).send({ accountId, date, name, type: "expense",
    amount: { amount, currency }, idempotencyKey: randomUUID() }).expect(201);
  return res.body.data.id;
}

async function ledger(accountId: string) {
  const [account] = await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, accountId));
  const live = await pool.query<{ id: string; name: string; amount: string }>(
    "SELECT id, name, amount FROM transactions WHERE account_id=$1 AND deleted_at IS NULL ORDER BY date, name, id", [accountId]);
  const imports = await pool.query("SELECT id FROM data_imports WHERE account_id=$1", [accountId]);
  return { balance: account.balance, live: live.rows, imports: imports.rowCount };
}

const statement: StatementRow[] = [
  { Date: "2026-04-02", Amount: "-20.00", Merchant: "Synthetic statement grocer" },
  { Date: "2026-04-08", Amount: "-5.00", Merchant: "Synthetic statement cafe" },
];

describe("A-02 CSV-wins import removes only reviewed rows (real Postgres)", () => {
  beforeAll(async () => {
    app = await getTestApp();
    const email = `a02-overwrite-${userId}@example.invalid`;
    const password = "SyntheticOverwriteReview123!";
    await db.insert(households).values({ id: householdId, name: "Synthetic A-02 overwrite review", currency: "ZMW" });
    await db.insert(users).values({ id: userId, email, username: `a02-overwrite-${userId}`,
      passwordHash: await hashPassword(password), emailVerified: true });
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  }, 30000);

  afterAll(async () => {
    await pool.query("DELETE FROM data_imports WHERE user_id=$1", [userId]);
    await db.delete(outboxEvents).where(eq(outboxEvents.householdId, householdId));
    await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
    await db.delete(transactions).where(eq(transactions.householdId, householdId));
    await db.delete(merchants).where(eq(merchants.householdId, householdId));
    await db.delete(accounts).where(eq(accounts.householdId, householdId));
    await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
    await db.delete(households).where(eq(households.id, householdId));
    await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [userId]);
    await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
    await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1", [userId]);
    await db.delete(users).where(eq(users.id, userId));
  });

  it("lists the rows it will remove, then removes exactly those", async () => {
    const accountId = await newAccount();
    const manualId = await postManual(accountId, "2026-04-05", "Synthetic manual entry", "7.50");
    const outsideId = await postManual(accountId, "2026-04-20", "Synthetic out-of-range entry", "1.00");
    const before = await ledger(accountId);
    const manual = before.live.find(row => row.id === manualId)!;
    const outside = before.live.find(row => row.id === outsideId)!;

    const removals = await preview(accountId, statement);
    expect(removals).toEqual([{ id: manualId, date: "2026-04-05", name: manual.name, type: "expense",
      amount: { amount: "7.50", currency }, version: expect.stringMatching(/^[0-9a-f]{64}$/) }]);

    expect((await execute(accountId, statement, removals).expect(200)).body).toMatchObject({ imported: 2, deleted: 1 });
    const after = await ledger(accountId);
    expect(after.live.filter(row => row.id !== outsideId).map(row => row.name))
      .toEqual(statement.map(row => row.Merchant));
    expect(after.live.find(row => row.id === outsideId)).toEqual(outside);
    expect(after.live.some(row => row.id === manualId)).toBe(false);
    expect(after.balance).toBe("474.00");
  });

  it("refuses with a 409 and writes nothing when a row is added after the preview", async () => {
    const accountId = await newAccount();
    await postManual(accountId, "2026-04-05", "Synthetic reviewed entry", "7.50");
    const removals = await preview(accountId, statement);
    expect(removals).toHaveLength(1);
    const addedId = await postManual(accountId, "2026-04-06", "Synthetic entry added after preview", "3.00");
    const before = await ledger(accountId);

    const refused = await execute(accountId, statement, removals).expect(409);
    expect(refused.body.error.code).toBe("IMPORT_OVERWRITE_CHANGED");
    expect(refused.body.error.details.removals.map((row: Removal) => row.id)).toContain(addedId);
    expect(await ledger(accountId)).toEqual(before);
  });

  it("refuses with a 409 and writes nothing when a reviewed row is edited after the preview", async () => {
    const accountId = await newAccount();
    const manualId = await postManual(accountId, "2026-04-05", "Synthetic entry before edit", "7.50");
    const removals = await preview(accountId, statement);
    await auth(request(app).put(`/api/transactions/${manualId}`)).send({ name: "Synthetic entry edited after preview" }).expect(200);
    const before = await ledger(accountId);

    expect((await execute(accountId, statement, removals).expect(409)).body.error.code).toBe("IMPORT_OVERWRITE_CHANGED");
    expect(await ledger(accountId)).toEqual(before);
  });

  it("refuses an execute that sends no reviewed set when the overwrite would remove rows", async () => {
    const accountId = await newAccount();
    await postManual(accountId, "2026-04-05", "Synthetic unreviewed entry", "7.50");
    const before = await ledger(accountId);

    expect((await execute(accountId, statement).expect(409)).body.error.code).toBe("IMPORT_OVERWRITE_CHANGED");
    expect(await ledger(accountId)).toEqual(before);
  });

  it("still lets an exact retry of an applied overwrite through with the reviewed set it was given", async () => {
    const accountId = await newAccount();
    await postManual(accountId, "2026-04-05", "Synthetic replaced entry", "7.50");
    const removals = await preview(accountId, statement);
    await execute(accountId, statement, removals).expect(200);
    const applied = await ledger(accountId);

    // The reviewed row is already gone; the retry removes nothing, so it is a subset of what was reviewed.
    expect((await execute(accountId, statement, removals).expect(200)).body).toMatchObject({ imported: 0, duplicate: 2, deleted: 0 });
    expect((await ledger(accountId)).live).toEqual(applied.live);
    expect(await preview(accountId, statement)).toEqual([]);
  });

  it("rejects all CSV-wins effects when row 2 names an impossible calendar day", async () => {
    const accountId = await newAccount();
    const originalName = "Willow Ledger";
    const originalId = await postManual(accountId, "2026-02-27", originalName, "7.50");
    const retainedId = await postManual(accountId, "2026-03-03", "Cedar Till", "1.00");

    const capturePostingState = async () => ({
      account: await db.select().from(accounts).where(eq(accounts.id, accountId)),
      rows: await db.select().from(transactions).where(eq(transactions.accountId, accountId))
        .orderBy(transactions.date, transactions.id),
      merchants: await db.select().from(merchants).where(eq(merchants.householdId, householdId)).orderBy(merchants.id),
      transactionAudits: (await pool.query<{ action: string }>(
        "SELECT * FROM audit_logs WHERE entity_type='transaction' AND (household_id=$1 OR user_id=$2) ORDER BY id",
        [householdId, userId],
      )).rows,
      outbox: await db.select().from(outboxEvents).where(eq(outboxEvents.householdId, householdId)).orderBy(outboxEvents.id),
    });
    const readHistory = async () => (await pool.query<{ error_log: string | null }>(
      "SELECT * FROM data_imports WHERE account_id=$1 ORDER BY id", [accountId],
    )).rows;
    const readImportAudits = async () => (await db.select().from(auditLogs).where(eq(auditLogs.entityId, accountId)))
      .filter(row => row.entityType === "transaction_import");

    const before = await capturePostingState();
    expect(before.account).toEqual([expect.objectContaining({ balance: "491.50", currency })]);
    expect(before.rows).toEqual([
      expect.objectContaining({
        id: originalId, date: "2026-02-27", name: originalName, amount: "7.50", currency,
        ownerUserId: userId, source: "manual", postingMode: "posted", postedBalanceDelta: "-7.50",
        postedAccountIsAsset: true, deletedAt: null,
      }),
      expect.objectContaining({ id: retainedId, date: "2026-03-03", deletedAt: null }),
    ]);
    expect(await readHistory()).toEqual([]);
    expect(await readImportAudits()).toEqual([]);

    const rows = [
      { Date: "2026-02-27", Amount: "-20.00", Merchant: "Synthetic R09.1 grocer", Currency: currency },
      { Date: "2026-02-30", Amount: "-5.00", Merchant: "Synthetic R09.1 cafe", Currency: currency },
    ];
    const dateError = expect.objectContaining({
      rowIndex: 2, field: "date", value: "2026-02-30", reason: expect.stringContaining("calendar day does not exist"),
    });
    const expectedRemoval = {
      id: originalId, date: "2026-02-27", name: originalName, type: "expense",
      amount: { amount: "7.50", currency }, version: expect.stringMatching(/^[0-9a-f]{64}$/),
    };

    // Preview and execute share the file, strategy, mapping and bound account currency.
    const reviewedRequest = async (fileRows: typeof rows, batchId: string) => {
      const draftBody = { ...body(accountId, fileRows), mapping: { ...mapping, currency: "Currency" } };
      const { body: draft } = await auth(request(app).post("/api/import/preview")).send(draftBody).expect(200);
      expect(draft.strategy).toBe("prioritize_csv");
      expect(draft.accountCurrency).toBe(currency);
      expect(draft.fingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(draft.removals).toEqual([expectedRemoval]);
      const removals: Removal[] = draft.removals;
      return {
        draft,
        executeBody: {
          ...draftBody, batchId, previewCurrency: draft.accountCurrency,
          reviewedRemovals: removals.map(({ id, version }) => ({ id, version })),
        },
      };
    };

    const batchId = randomUUID();
    const mixed = await reviewedRequest(rows, batchId);
    const validFirst = expect.objectContaining({
      ordinal: 1, date: "2026-02-27", type: "expense", status: "new", merchant: rows[0].Merchant,
    });
    expect(mixed.draft.rows).toEqual([validFirst]);
    expect(mixed.draft.errors).toEqual([dateError]);
    expect(mixed.draft.counts).toEqual({ new: 1, failed: 1, duplicate: 0, candidate: 0, conflict: 0 });
    expect(await capturePostingState()).toEqual(before);

    const rejected = await auth(request(app).post("/api/import/execute")).send(mixed.executeBody).expect(200);
    expect(rejected.body.errors).toEqual([dateError]);
    expect(rejected.body.imported, "a reviewed CSV-wins file with an impossible day must import zero").toBe(0);
    expect(rejected.body).toMatchObject({
      importId: expect.any(String), duplicate: 0, skipped: 0, failed: 1, deleted: 0, replayed: false,
    });
    expect(await capturePostingState()).toEqual(before);

    const failedHistory = await readHistory();
    expect(failedHistory).toEqual([expect.objectContaining({
      id: rejected.body.importId, account_id: accountId, household_id: householdId, user_id: userId,
      batch_key: batchId, source: "global_csv", strategy: "prioritize_csv", status: "failed",
      record_count: 2, successful_count: 0, imported_count: 0, failed_count: 1,
      duplicate_count: 0, skipped_count: 0, deleted_count: 0, row_outcomes: [{ ordinal: 2, outcome: "failed" }],
    })]);
    expect(JSON.parse(failedHistory[0].error_log ?? "null")).toEqual([dateError]);
    const failedAudits = await readImportAudits();
    expect(failedAudits).toEqual([expect.objectContaining({
      userId, householdId, action: "CREATE", details: expect.objectContaining({
        source: "csv_import", newValue: expect.objectContaining({
          accountId, importId: rejected.body.importId, strategy: "prioritize_csv", rowCount: 2, validRowCount: 1,
          imported: 0, duplicate: 0, skipped: 0, failed: 1, deleted: 0, errorCount: 1,
        }),
      }),
    })]);

    // Correcting the date can change the reviewed range. Preview the corrected file anew before submitting it.
    const correctedBatch = randomUUID();
    const corrected = await reviewedRequest([rows[0], { ...rows[1], Date: "2026-02-28" }], correctedBatch);
    expect(corrected.draft.rows).toEqual([
      validFirst, expect.objectContaining({ ordinal: 2, date: "2026-02-28", status: "new" }),
    ]);
    expect(corrected.draft.errors).toEqual([]);
    const posted = await auth(request(app).post("/api/import/execute")).send(corrected.executeBody).expect(200);
    expect(posted.body).toMatchObject({
      importId: expect.any(String), imported: 2, duplicate: 0, skipped: 0, failed: 0, deleted: 1,
      replayed: false, errors: [],
    });

    const after = await capturePostingState();
    expect(after.account).toEqual([expect.objectContaining({ balance: "474.00", currency })]);
    expect(after.rows).toHaveLength(4);
    expect(after.rows.find(row => row.id === originalId)).toMatchObject({
      amount: "7.50", postedBalanceDelta: "-7.50", deletedAt: expect.any(Date),
    });
    expect(after.rows.find(row => row.id === retainedId)).toEqual(before.rows[1]);
    expect(after.transactionAudits.filter(row => row.action === "DELETE")).toContainEqual(expect.objectContaining({
      entity_id: originalId, user_id: userId, household_id: householdId,
      details: expect.objectContaining({ source: "csv_import", importStrategy: "prioritize_csv",
        oldValue: expect.objectContaining({ accountId, amount: "7.50", postedBalanceDelta: "-7.50" }),
      }),
    }));
    expect(after.outbox.filter(row => row.eventType === "transaction.deleted" && row.aggregateId === originalId))
      .toEqual([expect.objectContaining({ aggregateType: "transaction", householdId, payload: { id: originalId } })]);
    const imported = after.rows.filter(row => row.source === "csv_import");
    expect(imported).toEqual([
      expect.objectContaining({ date: "2026-02-27", amount: "20.00", currency, name: rows[0].Merchant, deletedAt: null }),
      expect.objectContaining({ date: "2026-02-28", amount: "5.00", currency, name: rows[1].Merchant, deletedAt: null }),
    ]);
    const finalHistory = await readHistory();
    expect(finalHistory).toHaveLength(2);
    expect(finalHistory).toEqual(expect.arrayContaining([
      failedHistory[0],
      expect.objectContaining({
        id: posted.body.importId, batch_key: correctedBatch, status: "completed", imported_count: 2, deleted_count: 1,
        row_outcomes: [
          { ordinal: 1, outcome: "imported", transactionId: imported[0].id },
          { ordinal: 2, outcome: "imported", transactionId: imported[1].id },
        ],
      }),
    ]));
  });

  it("keeps an applied overwrite replayable after a failed calendar batch", async () => {
    const accountId = await newAccount();
    const submit = (targetAccountId: string, rows: StatementRow[], batchId = randomUUID()) =>
      execute(targetAccountId, rows, []).send({ batchId }).expect(200);
    const applied = await submit(accountId, statement);
    expect(applied.body).toMatchObject({ imported: 2, duplicate: 0, deleted: 0 });
    await postManual(accountId, "2026-04-05", "Cedar Bakery", "3.25");
    const before = await ledger(accountId);

    const rejectedRows = [
      { Date: "2026-04-04", Amount: "-4.00", Merchant: "Synthetic calendar batch grocer" },
      { Date: "2026-04-31", Amount: "-6.50", Merchant: "Synthetic calendar batch cafe" },
    ];
    const rejectedBatch = randomUUID();
    const rejected = await submit(accountId, rejectedRows, rejectedBatch);
    expect(rejected.body).toMatchObject({
      imported: 0, duplicate: 0, skipped: 0, deleted: 0, failed: 1,
      errors: [{ rowIndex: 2, field: "date", value: "2026-04-31" }],
    });
    const rejectedReplay = await submit(accountId, rejectedRows, rejectedBatch);
    expect(rejectedReplay.body).toEqual({ ...rejected.body, replayed: true });
    expect(await ledger(accountId)).toEqual({ ...before, imports: 2 });

    const otherAccountId = await newAccount();
    const otherApplied = await submit(otherAccountId, [statement[0]]);
    expect(otherApplied.body).toMatchObject({ imported: 1, deleted: 0 });

    // Only an applied overwrite on this account can anchor a fresh-key retry.
    expect(await preview(accountId, statement)).toEqual([]);
    const replay = await submit(accountId, statement);
    expect(replay.body).toMatchObject({ imported: 0, duplicate: 2, deleted: 0, replayed: false });
    expect(await ledger(accountId)).toEqual({ ...before, imports: 3 });
  });
});
