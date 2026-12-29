import { randomUUID } from "node:crypto";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import request from "supertest";
import { and, eq, inArray, or, sql } from "drizzle-orm";
import { shiftCalendarDate } from "@shared/household-calendar";
import type { ReportsNetWorthResponse } from "@shared/reports";
import {
  accounts, auditLogs, dataExports, holdings, householdMembers, households, netWorthSnapshots, securities, users,
} from "@shared/schema";
import { getTestApp } from "../../../__tests__/fixtures";
import { hashPassword } from "../../../auth";
import { db } from "../../../db";
import { analyticsCache } from "../../../services/AnalyticsCache";

const today = new Date().toISOString().slice(0, 10);
const first = shiftCalendarDate(today, -30);
const last = shiftCalendarDate(today, 1);
const reportPath = "/api/reports/net-worth";
const exportsPath = "/api/reports/exports";
const filename = `networth_${first}_${last}.csv`;
const columns = "date,netWorth,assets,liabilities,currency";
const password = "SyntheticFin14NetWorth123!";
const intent = {
  reportType: "networth", format: "csv", startDate: first, endDate: last, scope: "household", interval: "day",
  includePending: false, includeCharts: false, includeForecast: false, forecastMonths: 3,
} as const;
const zmw = (amount: string) => ({ amount, currency: "ZMW" });

let app: Awaited<ReturnType<typeof getTestApp>>;
let householdId: string, userId: string, securityId: string;
let headers: Record<string, string>;

const signed = (test: request.Test) => test.set(headers);
const create = () => signed(request(app).post(exportsPath)).send(intent);
const metadata = (id: string) => signed(request(app).get(`${exportsPath}/${id}`));
const fileUrl = (id: string) => `${exportsPath}/${id}?download=true`;
const download = (id: string) => signed(request(app).get(fileUrl(id)));

async function netWorth(): Promise<ReportsNetWorthResponse> {
  const response = await signed(request(app).get(reportPath)).query({
    from: first, to: last, scope: intent.scope, interval: intent.interval, includePending: intent.includePending,
  }).expect(200);
  expect(response.body.success).toBe(true);
  return response.body.data;
}

async function setPrice(price: string | null) {
  const [row] = await db.update(securities).set({ currentPrice: price }).where(eq(securities.id, securityId))
    .returning({ currentPrice: securities.currentPrice });
  expect(row?.currentPrice).toBe(price);
}

async function expectCurrent(amount: string, assets: string, incomplete: boolean) {
  const report = await netWorth();
  expect(report).toMatchObject({
    range: { from: first, to: last, baseCurrency: "ZMW" }, historyCoverage: "current_only",
    incomplete, omittedValuations: incomplete ? ["holdings"] : [],
    latest: { netWorth: zmw(amount), assets: zmw(assets), liabilities: zmw("250.00") },
  });
}

function expectUnavailable(response: request.Response) {
  expect(response.status).toBe(422);
  expect(response.headers["content-type"]).toContain("application/json");
  expect(response.headers["content-disposition"]).toBeUndefined();
  expect(response.body).toEqual({ success: false, error: {
    code: "FINANCIAL_DATA_UNAVAILABLE", message: "Required valuation data is unavailable for visible account-linked wealth",
    timestamp: expect.any(String),
  } });
}

function csvRows(response: request.Response) {
  expect(response.status).toBe(200);
  expect(response.headers["content-type"]).toContain("text/csv");
  expect(response.headers["content-disposition"]).toBe(`attachment; filename="${filename}"`);
  const [header, ...rows] = response.text.trimEnd().split(/\r?\n/);
  expect(header).toBe(columns);
  return rows.map(row => row.split(","));
}

async function expectCurrentCsv(id: string, amount: string) {
  expect(csvRows(await download(id))).toEqual([[expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), amount, "", "", "ZMW"]]);
}

const jobs = () => db.select().from(dataExports).where(and(
  eq(dataExports.householdId, householdId), eq(dataExports.userId, userId),
)).orderBy(dataExports.id);
const publicationAudits = () => db.select().from(auditLogs).where(and(
  eq(auditLogs.userId, userId), eq(auditLogs.entityType, "data_export"), inArray(auditLogs.action, ["CREATE", "PROCESS"]),
)).orderBy(auditLogs.id);

async function completeExport(recordCount: number): Promise<string> {
  const response = await create().expect(200);
  const { data } = response.body;
  expect(data).toMatchObject({ id: expect.any(String), householdId, userId, exportType: "networth", fileFormat: "csv",
    dateRangeStart: first, dateRangeEnd: last, status: "completed", parameters: intent, recordCount, fileUrl: fileUrl(data.id) });
  return data.id;
}

function expectAudit(action: "CREATE" | "PROCESS", id: string, recordCount: number) {
  return expect.objectContaining({ action, householdId, userId, entityType: "data_export", entityId: id,
    details: expect.objectContaining({ fileName: filename, recordCount, dateRangeStart: first, dateRangeEnd: last }) });
}

describe("FIN-14 net worth CSV requires complete valuation data", () => {
  beforeAll(async () => { app = await getTestApp(); }, 30_000);

  beforeEach(async () => {
    householdId = randomUUID();
    userId = randomUUID();
    securityId = randomUUID();
    const brokerageId = randomUUID();
    const tag = userId.replaceAll("-", "").slice(0, 12);
    const email = `fin14-${tag}@example.invalid`;
    const passwordHash = await hashPassword(password);
    await db.transaction(async tx => {
      await tx.insert(users).values({ id: userId, email, username: `fin14-${tag}`, passwordHash, emailVerified: true });
      await tx.insert(households).values({ id: householdId, name: "Synthetic FIN-14 net worth", currency: "ZMW" });
      await tx.insert(householdMembers).values({ householdId, userId, role: "owner" });
      const ownedAccounts = [
        { name: "FIN-14 checking", type: "checking", isAsset: true, balance: "1000.00" },
        { name: "FIN-14 owed card", type: "credit", isAsset: false, balance: "300.00" },
        { name: "FIN-14 overpaid card", type: "credit", isAsset: false, balance: "-50.00" },
        { id: brokerageId, name: "FIN-14 brokerage", type: "investment", isAsset: true, balance: "0.00" },
      ] as const;
      await tx.insert(accounts).values(ownedAccounts.map(row => ({
        ...row, householdId, ownerUserId: userId, currency: "ZMW", initialBalance: row.balance,
      })));
      await tx.insert(securities).values({ id: securityId, symbol: `FN${tag}`, name: "FIN-14 fixture security",
        type: "stock", currency: "ZMW", currentPrice: "2.0000" });
      await tx.insert(holdings).values({ householdId, accountId: brokerageId, securityId, quantity: "10", costBasis: "0.00" });
    });
    const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    expect(login.body.data.user).toMatchObject({ id: userId, emailVerified: true });
    const cookies = login.headers["set-cookie"] as unknown as string[] | undefined;
    const cookie = cookies?.find(value => value.startsWith("connect.sid="))?.split(";", 1)[0];
    if (!cookie) throw new Error("Missing signed session cookie");
    expect(decodeURIComponent(cookie)).toMatch(/^connect\.sid=s:/);
    headers = { Cookie: cookie, "X-Capital-Subject": userId, "X-Capital-Household": householdId };
  });

  afterEach(async () => {
    if (!householdId || !userId) return;
    await db.transaction(async tx => {
      await tx.delete(dataExports).where(and(eq(dataExports.householdId, householdId), eq(dataExports.userId, userId)));
      await tx.delete(auditLogs).where(or(eq(auditLogs.householdId, householdId), eq(auditLogs.userId, userId)));
      await tx.delete(holdings).where(eq(holdings.householdId, householdId));
      await tx.delete(securities).where(eq(securities.id, securityId));
      await tx.delete(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, householdId));
      await tx.execute(sql`delete from outbox_events where household_id = ${householdId}`);
      await tx.delete(accounts).where(eq(accounts.householdId, householdId));
      await tx.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
      await tx.delete(households).where(eq(households.id, householdId));
      await tx.execute(sql`delete from "session" where sess->>'userId' = ${userId}`);
      await tx.execute(sql`delete from security_audit_logs where user_id = ${userId} or target_user_id = ${userId}`);
      await tx.delete(users).where(eq(users.id, userId));
    });
    await analyticsCache.invalidateHousehold(householdId);
  });

  it("creates and downloads a complete current-only export with the existing header", async () => {
    await expectCurrent("770.00", "1020.00", false);
    const id = await completeExport(1);
    await expectCurrentCsv(id, "770.00");
    expect(await jobs()).toEqual([expect.objectContaining({ id, status: "completed", fileUrl: fileUrl(id), recordCount: 1 })]);
    const audits = await publicationAudits();
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(expect.arrayContaining([expectAudit("CREATE", id, 1), expectAudit("PROCESS", id, 1)]));
  });

  it("refuses creation when the signed report can only show an account subtotal", async () => {
    await setPrice(null);
    await expectCurrent("750.00", "1000.00", true);
    expect(await jobs()).toEqual([]);
    expectUnavailable(await create());
    expect(await jobs()).toEqual([expect.objectContaining({
      id: expect.any(String), householdId, userId, exportType: "networth", fileFormat: "csv", status: "failed",
      fileUrl: null, recordCount: null, dateRangeStart: first, dateRangeEnd: last, parameters: intent,
    })]);
    expect(await publicationAudits()).toEqual([]);
  });

  it("withholds a previously completed download after price loss and recovers the same export", async () => {
    // A valid stored intent lets this route be exercised independently of CSV creation.
    const id = randomUUID();
    await db.insert(dataExports).values({ id, householdId, userId, exportType: "networth", fileFormat: "csv",
      dateRangeStart: first, dateRangeEnd: last, parameters: intent, status: "completed", recordCount: 1, fileUrl: fileUrl(id) });
    const beforeMetadata = (await metadata(id).expect(200)).body;
    expect(beforeMetadata).toMatchObject({ success: true, data: { id, status: "completed", fileUrl: fileUrl(id), parameters: intent } });
    const priced = await download(id);
    const beforeJobs = await jobs();
    const beforeAudits = await publicationAudits();
    await setPrice(null);
    await expectCurrent("750.00", "1000.00", true);

    expectUnavailable(await download(id));
    expect(csvRows(priced)).toEqual([[expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/), "770.00", "", "", "ZMW"]]);
    expect(beforeAudits).toEqual([expectAudit("PROCESS", id, 1)]);
    expect((await metadata(id).expect(200)).body).toEqual(beforeMetadata);
    expect(await jobs()).toEqual(beforeJobs);
    expect(await publicationAudits()).toEqual(beforeAudits);

    await setPrice("3.0000");
    await expectCurrent("780.00", "1030.00", false);
    await expectCurrentCsv(id, "780.00");
    expect(await jobs()).toEqual(beforeJobs);
    expect(await publicationAudits()).toEqual([expectAudit("PROCESS", id, 1), expectAudit("PROCESS", id, 1)]);
  });

  it("keeps complete stored snapshot rows exportable even when today's holding is unpriced", async () => {
    const date = shiftCalendarDate(today, -7);
    await setPrice(null);
    await db.insert(netWorthSnapshots).values({ householdId, date, currency: "ZMW",
      totalAssets: "1040.00", totalLiabilities: "250.00", netWorth: "790.00" });
    const historical = await netWorth();
    expect(historical).toMatchObject({ historyCoverage: "snapshots", latest: { date, netWorth: zmw("790.00") } });
    expect(historical).not.toHaveProperty("incomplete");
    expect(historical).not.toHaveProperty("omittedValuations");
    const id = await completeExport(1);
    expect(csvRows(await download(id))).toEqual([[date, "790.00", "1040.00", "250.00", "ZMW"]]);
  });
});
