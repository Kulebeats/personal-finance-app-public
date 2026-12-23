/**
 * R09/FIN-15: real test-mode HTTP + protected disposable PostgreSQL.
 * No import/auth/writer/repository mocks. This is not a browser/production test:
 * getTestApp retains the existing NODE_ENV=test CSRF/limiter policy.
 * Current FIN-15 extension: actual client CSV parsing, signed preview and persistence.
 */
import request from "supertest";
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { calendarClock } from "../../services/householdCalendarToday";
import { and, eq } from "drizzle-orm";
import { db, pool } from "../../db";
import { accounts, auditLogs, categories, categoryGroups, householdMembers,
  households, merchants, securityAuditLogs, transactions, users } from "@shared/schema";
import { hashPassword } from "../../auth";
import { getTestApp } from "../../__tests__/fixtures";
import { verifyDatabaseTarget } from "../../testing/test-target.mjs";
import type { ImportDateFormat } from "@shared/import-date";
import { previewImportDates } from "../../../client/src/components/import/datePreview";
import { parseCsvRecords, parseTransactionCsv } from "../../../client/src/components/accounts/parseTransactionCsv";

const householdId = randomUUID(), userId = randomUUID();
const aliasGroupId = randomUUID(), aliasCategoryId = randomUUID();
const email = `r09-dates-${userId}@example.invalid`;
let app: Awaited<ReturnType<typeof getTestApp>>;
let cookie = "", seededHousehold = false, seededUser = false;

function assertRequestedWorkerZone() {
  const requested = process.env.PFA_R09_EXPECTED_WORKER_TZ;
  if (requested === undefined) return; // Ordinary CI has no zone-specific requirement.
  const offsets = { "America/Los_Angeles": [480, 420], "Pacific/Kiritimati": [-840, -840] };
  if (requested !== "America/Los_Angeles" && requested !== "Pacific/Kiritimati") {
    throw new Error("PFA_R09_EXPECTED_WORKER_TZ must name an R09 acceptance zone");
  }
  const configuredTimeZone = process.env.TZ;
  if (configuredTimeZone !== requested) {
    throw new Error(`R09 requires worker TZ=${requested}; received ${JSON.stringify(configuredTimeZone ?? null)}`);
  }
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const januaryOffsetMinutes = new Date("2026-01-15T12:00:00Z").getTimezoneOffset();
  const julyOffsetMinutes = new Date("2026-07-15T12:00:00Z").getTimezoneOffset();
  const [january, july] = offsets[requested];
  const observation = { configuredTimeZone, timeZone, januaryOffsetMinutes, julyOffsetMinutes, workerPid: process.pid };
  if (timeZone !== requested || januaryOffsetMinutes !== january || julyOffsetMinutes !== july) {
    throw new Error(`R09 expected worker zone ${requested} with January/July offsets ${january},${july}; observed ${JSON.stringify(observation)}`);
  }
  console.info(`[R09_WORKER_ZONE] ${JSON.stringify(observation)}`);
}

async function newAccount() {
  const id = randomUUID();
  await db.insert(accounts).values({ id, householdId, ownerUserId: userId,
    name: `R09 dates ${id}`, type: "checking", currency: "ZMW",
    balance: "1000.00", initialBalance: "1000.00", isPrivate: false, isAsset: true });
  return id;
}
function signed(req: request.Test) {
  return req.set("Cookie", cookie).set("X-Capital-Subject", userId).set("X-Capital-Household", householdId);
}
function post(path: string, body: object) {
  return signed(request(app).post(path)).send(body);
}
function rowsFor(accountId: string) {
  return db.select().from(transactions).where(and(
    eq(transactions.householdId, householdId), eq(transactions.accountId, accountId),
  ));
}
async function accountState(accountId: string) {
  const [account] = await db.select({ balance: accounts.balance, updatedAt: accounts.updatedAt })
    .from(accounts).where(and(eq(accounts.id, accountId), eq(accounts.householdId, householdId)));
  return account;
}
async function writerSideEffects() {
  // Snapshot full rows: an erroneous update to an existing merchant matters too.
  const transactionAudits = await db.select().from(auditLogs).where(and(
    eq(auditLogs.householdId, householdId), eq(auditLogs.entityType, "transaction"),
  )).orderBy(auditLogs.id);
  const householdMerchants = await db.select().from(merchants)
    .where(eq(merchants.householdId, householdId)).orderBy(merchants.id);
  return { transactionAudits, householdMerchants };
}
async function assertReadback(accountId: string, expectedDate: string) {
  const stored = await rowsFor(accountId);
  expect(stored, `Expected one persisted row on account ${accountId}`).toHaveLength(1);
  expect(stored[0].date).toBe(expectedDate); // independent calendar literal, not reparsed expectation
  const read = await signed(request(app).get(`/api/transactions/${stored[0].id}`)).expect(200);
  expect(read.body.data).toMatchObject({ id: stored[0].id, accountId, date: expectedDate });
  const csv = await signed(request(app).get(`/api/accounts/${accountId}/transactions/export`)).expect(200);
  expect(parseCsvRecords(csv.text)[1][0]).toBe(expectedDate);
  return stored[0];
}
function globalBody(accountId: string, rows: Record<string, string>[], dateFormat: ImportDateFormat) {
  return { targetAccountId: accountId, strategy: "prioritize_coppercoin",
    mapping: { date: "Date", amount: "Amount", merchant: "Merchant" },
    categoryMapping: {}, rows, dateFormat };
}
const supported: [string, ImportDateFormat, string][] = [
  ["01/02/2026", "DD/MM/YYYY", "2026-02-01"],
  ["01/02/2026", "MM/DD/YYYY", "2026-01-02"],
  ["2026-03-14", "auto", "2026-03-14"],
  ["25/12/2026", "auto", "2026-12-25"],
  ["12/25/2026", "auto", "2026-12-25"],
  ["2026/12/25", "auto", "2026-12-25"],
  ["14 Mar 2026", "auto", "2026-03-14"],
  ["2028-02-29", "auto", "2028-02-29"],
  ["2000-02-29", "auto", "2000-02-29"],
  ["2026-03-14T00:30:00+14:00", "auto", "2026-03-14"],
  ["2026-03-14T23:30:00-11:00", "auto", "2026-03-14"],
];

describe.skipIf(process.env.PFA_TEST_MODE !== "database")("R09 CSV dates real HTTP/DB acceptance", () => {
  beforeAll(async () => {
    assertRequestedWorkerZone();
    // This suite probes date parsing, including Feb 29, 2028 within the write horizon.
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2027-03-01T12:00:00Z"));
    // Repeat the protected global-setup identity check before any fixture write.
    await verifyDatabaseTarget();
    app = await getTestApp();
    await db.insert(households).values({ id: householdId, name: "Synthetic R09 dates", currency: "ZMW" });
    seededHousehold = true;
    const password = `R09!test-${randomBytes(24).toString("base64url")}`;
    try {
      await db.insert(users).values({ id: userId, email, username: `r09-${userId}`,
        passwordHash: await hashPassword(password), emailVerified: true, mfaEnabled: false,
        timezone: "Africa/Lusaka" });
    } catch {
      throw new Error("Synthetic R09 actor insert failed");
    }
    seededUser = true;
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
    await db.insert(categoryGroups).values({ id: aliasGroupId, householdId,
      name: "R09 alias group", type: "income", displayOrder: 0 });
    await db.insert(categories).values({ id: aliasCategoryId, householdId, groupId: aliasGroupId,
      name: "25/12/2026", displayOrder: 0 });
    try {
      const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
      const cookies = login.headers["set-cookie"] as unknown as string[] | undefined;
      expect(cookies?.length).toBeGreaterThan(0);
      cookie = cookies!.map(value => value.split(";")[0]).join("; ");
      const session = await request(app).get("/api/auth/session").set("Cookie", cookie).expect(200);
      expect(session.body.data.state).toBe("ready");
    } catch {
      throw new Error("Synthetic R09 sign-in or session verification failed");
    }
  }, 30000);

  afterAll(async () => {
    vi.restoreAllMocks();
    // Only exact random fixture identities; no table-wide cleanup or shared target mutation.
    if (seededUser) {
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\'=$1', [userId]);
      await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, userId));
      await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
    }
    if (seededHousehold) await db.delete(households).where(eq(households.id, householdId));
    if (seededUser) await db.delete(users).where(eq(users.id, userId));
    if (seededHousehold) {
      expect(await db.select({ id: transactions.id }).from(transactions)
        .where(eq(transactions.householdId, householdId))).toEqual([]);
      expect(await db.select({ id: accounts.id }).from(accounts)
        .where(eq(accounts.householdId, householdId))).toEqual([]);
    }
  });

  it.each(supported)("global %s with %s persists/readbacks %s", async (raw, dateFormat, expected) => {
    const accountId = await newAccount();
    const uploaded = await request(app).post("/api/import/parse").set("Cookie", cookie)
      .attach("file", Buffer.from(`Date,Amount,Merchant\n${raw},1.00,R09 global`),
        { filename: "r09-dates.csv", contentType: "text/csv" }).expect(200);
    expect(uploaded.body.rows).toEqual([{ Date: raw, Amount: "1.00", Merchant: "R09 global" }]);
    const preview = previewImportDates(uploaded.body.rows, "Date", dateFormat);
    expect(preview.hasErrors).toBe(false);
    expect(preview.dates[0].dateString).toBe(expected);
    const result = await post("/api/import/execute", globalBody(accountId, preview.rows, dateFormat)).expect(200);
    expect(result.body).toMatchObject({ imported: 1, skipped: 0, errors: [] });
    await assertReadback(accountId, expected);
  });

  it("global alias mappings retain raw Notes/Merchant/Category through HTTP and DB", async () => {
    const accountId = await newAccount();
    const raw = "25/12/2026";
    const uploaded = await signed(request(app).post("/api/import/parse"))
      .attach("file", Buffer.from("When,Amount\n25/12/2026,1.00"),
        { filename: "r09-alias.csv", contentType: "text/csv" }).expect(200);
    expect(uploaded.body.rows).toEqual([{ When: raw, Amount: "1.00" }]);
    const preview = previewImportDates(uploaded.body.rows, "When", "auto");
    expect(preview.dates[0].dateString).toBe("2026-12-25");
    expect(preview.rows).toEqual([{ When: raw, Amount: "1.00" }]);
    const body = { ...globalBody(accountId, preview.rows, "auto"),
      mapping: { date: "When", amount: "Amount", merchant: "When", category: "When", description: "When" },
      categoryMapping: { [raw]: aliasCategoryId } };
    const before = await accountState(accountId);
    const effectsBefore = await writerSideEffects();
    const signedPreview = await post("/api/import/preview", body).expect(200);
    expect(signedPreview.body).toMatchObject({ accountCurrency: "ZMW", errors: [], counts: { new: 1, failed: 0 } });
    expect(signedPreview.body.rows).toMatchObject([
      { ordinal: 1, date: "2026-12-25", merchant: raw, notes: raw, status: "new" },
    ]);
    expect(signedPreview.body.rows).toHaveLength(1);
    expect(await rowsFor(accountId)).toEqual([]);
    expect(await accountState(accountId)).toEqual(before);
    expect(await writerSideEffects()).toEqual(effectsBefore);
    const result = await post("/api/import/execute", { ...body, previewCurrency: signedPreview.body.accountCurrency }).expect(200);
    expect(result.body).toMatchObject({ imported: 1, errors: [] });
    const stored = await assertReadback(accountId, "2026-12-25");
    expect(stored).toMatchObject({ name: "25/12/2026", notes: "25/12/2026", categoryId: aliasCategoryId });
    const [merchant] = await db.select().from(merchants).where(eq(merchants.id, stored.merchantId!));
    expect(merchant.name).toBe("25/12/2026");
  });

  it.each(["2026-02-30", "2026-02-29", "1900-02-29", "01/02/2026",
    "2026-02-30T12:00:00Z", "2026-03-14T25:00:00Z"])(
    "global direct HTTP bypass rejects %s without transaction/balance/merchant/transaction-audit effects", async raw => {
      const accountId = await newAccount(), before = await accountState(accountId);
      const effectsBefore = await writerSideEffects();
      const result = await post("/api/import/execute", globalBody(accountId,
        [{ Date: raw, Amount: "1.00", Merchant: "Invalid R09" }], "auto")).expect(200);
      expect(result.body).toMatchObject({ imported: 0, skipped: 0,
        errors: [{ rowIndex: 1, field: "date", value: raw, reason: expect.any(String) }] });
      expect(await rowsFor(accountId)).toEqual([]);
      expect(await accountState(accountId)).toEqual(before);
      expect(await writerSideEffects()).toEqual(effectsBefore);
    },
  );

  it.each(supported)("account %s with %s persists/readbacks %s through the client CSV parser",
    async (raw, dateFormat, expected) => {
      const accountId = await newAccount();
      const header = "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags";
      const line = [raw, '"R09, account"', "", "", "", '"Parser retained, with quotes"', "1.00", ""].join(",");
      const parsed = parseTransactionCsv([header, line].join("\n"), dateFormat);
      expect(parsed).toHaveLength(1);
      expect(parsed[0]).toMatchObject({ date: expected, merchant: "R09, account", notes: "Parser retained, with quotes" });
      const result = await post(`/api/accounts/${accountId}/transactions/import`, { transactions: parsed, adjustBalance: false }).expect(200);
      expect(result.body.data?.imported).toBe(1);
      const stored = await assertReadback(accountId, expected);
      expect(stored).toMatchObject({ notes: "Parser retained, with quotes", currency: "ZMW" });
      expect((await accountState(accountId)).balance).toBe("1000.00");
    },
  );

  it.each(["2026-02-30", "2026-02-29", "1900-02-29", "01/02/2026", "2026-2-1",
    "2026-03-14T00:00:00Z"])("account direct invalid batch %s returns indexed 400 without transaction/balance/merchant/transaction-audit effects", async date => {
    const accountId = await newAccount(), before = await accountState(accountId);
    const effectsBefore = await writerSideEffects();
    const result = await post(`/api/accounts/${accountId}/transactions/import`, {
      transactions: [
        { date: "2026-03-14", merchant: "Valid first R09", amount: "1.00" },
        { date, merchant: "Invalid second R09", amount: "1.00" },
      ], adjustBalance: false,
    }).expect(400);
    expect(result.body.error).toMatchObject({ code: "VALIDATION_ERROR", fields: expect.arrayContaining([
      expect.objectContaining({ field: "transactions.1.date", message: expect.any(String) }),
    ]) });
    expect(await rowsFor(accountId)).toEqual([]);
    expect(await accountState(accountId)).toEqual(before);
    expect(await writerSideEffects()).toEqual(effectsBefore);
  });
});
