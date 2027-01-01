import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import type { ReportsForecastResponse, ReportsIncomeResponse, ReportsSavingsRateResponse } from "@shared/reports";
import { auditLogs, householdMembers, households, securityAuditLogs, transactions, users } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { AnalyticsCache, analyticsCache } from "../../../services/AnalyticsCache";
import { calendarClock } from "../../../services/householdCalendarToday";

type Actor = Pick<SignedHousehold, "app" | "headers" | "householdId" | "userId">;
type DateRange = { from: string; to: string };
const endpoints = ["income", "savingsRate", "forecast"] as const;
type Endpoint = typeof endpoints[number];
const paths = {
  income: "/api/reports/income",
  savingsRate: "/api/reports/savings-rate",
  forecast: "/api/reports/forecast",
};
const baselineMonths = 4;

function reportQuery(endpoint: Endpoint, range: DateRange) {
  const scope = { scope: "household", includePending: false };
  return endpoint === "forecast"
    ? { ...scope, metric: "income", projectionMonths: 1, baselineMonths }
    : { ...scope, ...range, interval: "month" };
}

function signedReport(actor: Actor, endpoint: Endpoint, range: DateRange) {
  return request(actor.app).get(paths[endpoint]).set(actor.headers).query(reportQuery(endpoint, range));
}

async function readReports(actor: Actor, range: DateRange) {
  const income = await signedReport(actor, "income", range).expect(200);
  const savingsRate = await signedReport(actor, "savingsRate", range).expect(200);
  const forecast = await signedReport(actor, "forecast", range).expect(200);
  for (const response of [income, savingsRate, forecast]) {
    expect(response.body.success).toBe(true);
  }
  return {
    income: income.body.data as ReportsIncomeResponse,
    savingsRate: savingsRate.body.data as ReportsSavingsRateResponse,
    forecast: forecast.body.data as ReportsForecastResponse,
  };
}

const money = (amount: number) => ({ amount: amount.toFixed(2), currency: "ZMW" });

function expectReports(
  reports: Awaited<ReturnType<typeof readReports>>,
  periods: number,
  income: number,
  savingsRate: number,
) {
  const expense = 40;
  const net = income - expense;
  expect(reports.income.totals).toEqual({
    income: money(income * periods), expenses: money(expense * periods), net: money(net * periods),
  });
  expect(reports.income.series.map(({ label: _label, ...point }) => point)).toEqual(
    Array.from({ length: periods }, () => ({ income: money(income), expenses: money(expense), net: money(net) })),
  );
  expect(reports.savingsRate.series.map(({ income, expenses, savings, savingsRate }) =>
    ({ income, expenses, savings, savingsRate }))).toEqual(
    Array.from({ length: periods }, () => ({ income: money(income), expenses: money(expense), savings: money(net), savingsRate })),
  );
  expect(reports.forecast.metric).toBe("income");
  // The forecast reads its own full months, not the reports' range.
  expect(reports.forecast.baseline).toEqual({ months: baselineMonths, average: income, trend: 0 });
  expect(reports.forecast.projection.map(({ month, predicted }) => ({ month, predicted })))
    .toEqual([{ month: "2026-03", predicted: income }]);
}

function backendFixture() {
  const entries = new Map<string, unknown>();
  const read = vi.fn((key: string) => entries.get(key) ?? null);
  const write = vi.fn((key: string, value: unknown) => { entries.set(key, value); });
  const assertCurrent = vi.fn();
  const cache = new AnalyticsCache({
    assertCurrent,
    async getJson<T>(key: string): Promise<T | null> {
      return read(key) as T | null;
    },
    async setJson<T>(key: string, value: T) {
      write(key, value);
    },
    invalidate: async () => 0,
  });
  return { cache, entries, read, write, assertCurrent };
}

async function reportCacheKey(endpoint: Endpoint, householdId: string, params: Record<string, unknown>) {
  // Record the canonical key through the unaffected cache branch. The endpoint
  // is a prefix, so this also finds keys for reports that already bypass reads.
  const { cache, write } = backendFixture();
  await cache.getOrCompute("dashboard", householdId, params, async () => ({ control: true }));
  expect(write).toHaveBeenCalledTimes(1);
  const key = write.mock.calls[0]?.[0];
  if (!key?.startsWith("analytics:dashboard:")) throw new Error("Expected a dashboard cache key");
  return key.replace(/^analytics:dashboard:/, "analytics:" + endpoint + ":");
}

it("uses current custody for identical signed income, savings-rate and forecast requests", async () => {
  const owner = await createSignedHousehold("fin05-private-report-refresh", "ZMW");
  const userId = randomUUID();
  try {
    const email = "fin05-reports-admin-" + userId + "@example.invalid";
    const password = "SyntheticFin05ReportAdmin9!";
    await db.insert(users).values({
      id: userId, email, username: "report-admin-" + userId,
      passwordHash: await hashPassword(password), emailVerified: true,
    });
    await db.insert(householdMembers).values({ householdId: owner.householdId, userId, role: "admin" });
    const login = await request(owner.app).post("/api/auth/login").send({ email, password }).expect(200);
    const reader: Actor = {
      app: owner.app, householdId: owner.householdId, userId,
      headers: {
        Cookie: (login.headers["set-cookie"] as unknown as string[]).join("; "),
        "X-Capital-Subject": userId, "X-Capital-Household": owner.householdId,
      },
    };
    const keptAccount = await insertAccount(owner);
    const withdrawnAccount = await insertAccount(owner);
    const householdZone = "America/Los_Angeles";
    await db.update(households).set({ timeZone: householdZone }).where(eq(households.id, owner.householdId));
    // April 1 at 01:00 UTC is March 31 in the household. The four full months before March start in November.
    const range = { from: "2025-11-30", to: "2026-03-31" };
    const dates = [range.from, "2025-12-01", "2026-01-01", "2026-02-01", "2026-03-01"];
    await db.insert(transactions).values(dates.flatMap(date => {
      const posting = {
        householdId: owner.householdId, ownerUserId: owner.userId, currency: "ZMW", date, isPending: false,
      };
      return [
        { ...posting, accountId: keptAccount, name: "Visible income", type: "income" as const, amount: "100.00" },
        { ...posting, accountId: keptAccount, name: "Visible expense", type: "expense" as const, amount: "40.00" },
        { ...posting, accountId: withdrawnAccount, name: "Withdrawn income", type: "income" as const, amount: "60.00" },
      ];
    }));

    const { cache, entries, read, write, assertCurrent } = backendFixture();
    const binding = vi.spyOn(analyticsCache, "getOrCompute").mockImplementation(cache.getOrCompute.bind(cache));
    const calls = () => binding.mock.calls.map(([endpoint, householdId, params]) => ({ endpoint, householdId, params }));
    // Freeze receipt timestamps at the session's real time independently of the household date.
    const receiptTime = new Date();
    vi.useFakeTimers({ toFake: ["Date"], now: receiptTime });
    const clock = vi.spyOn(calendarClock, "now").mockImplementation(() => new Date("2026-04-01T01:00:00Z"));
    try {
      const before = await readReports(reader, range);
      expectReports(before, dates.length, 160, 75);
      const beforeCalls = calls();
      expect(beforeCalls).toEqual(endpoints.map(endpoint => ({
        endpoint, householdId: reader.householdId,
        params: expect.objectContaining({ ...reportQuery(endpoint, range), userId }),
      })));

      const oldGeneratedAt = new Date(receiptTime.getTime() - 60_000).toISOString();
      const oldKeys = new Map<string, unknown>();
      for (const [index, endpoint] of endpoints.entries()) {
        const { householdId, params } = beforeCalls[index]!;
        const key = await reportCacheKey(endpoint, householdId, params);
        const { generatedAt, ...data } = before[endpoint];
        expect(generatedAt).toBe(receiptTime.toISOString());
        const oldEntry = { data, generatedAt: oldGeneratedAt };
        entries.set(key, oldEntry);
        oldKeys.set(key, oldEntry);
      }
      expect(oldKeys.size).toBe(endpoints.length);

      read.mockClear();
      write.mockClear();
      const control = { userId, scope: "household", fixture: "report-privacy-cache-hit" };
      const computeControl = vi.fn(async () => ({ control: "warm" }));
      const cachedControl = await cache.getOrCompute("dashboard", reader.householdId, control, computeControl);
      await expect(cache.getOrCompute("dashboard", reader.householdId, control, computeControl)).resolves.toEqual(cachedControl);
      expect(computeControl).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read.mock.calls[1]?.[0]).toBe(read.mock.calls[0]?.[0]);
      expect(write).toHaveBeenCalledTimes(1);

      const changed = await request(owner.app).put("/api/accounts/" + withdrawnAccount)
        .set(owner.headers).send({ isPrivate: true }).expect(200);
      expect(changed.body.data).toMatchObject({ id: withdrawnAccount, isPrivate: true });

      binding.mockClear();
      read.mockClear();
      write.mockClear();
      assertCurrent.mockClear();
      const after = await readReports(reader, range);
      expect(calls()).toEqual(beforeCalls);
      expectReports(after, dates.length, 100, 60);
      for (const endpoint of endpoints) expect(after[endpoint].generatedAt).toBe(receiptTime.toISOString());
      for (const [key, entry] of oldKeys) expect(entries.get(key)).toEqual(entry);
      expect(assertCurrent).toHaveBeenCalledTimes(6);
      expect(read).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();

      const demoted = await request(owner.app).put("/api/household/members/" + userId + "/role")
        .set(owner.headers).send({ role: "member" }).expect(200);
      expect(demoted.body.data.member).toMatchObject({ role: "member" });
      binding.mockClear();
      for (const endpoint of endpoints) {
        const denied = await signedReport(reader, endpoint, range).expect(403);
        expect(denied.body).toMatchObject({ success: false, error: { code: "FORBIDDEN" } });
        expect(denied.body).not.toHaveProperty("data");
      }
      expect(binding).not.toHaveBeenCalled();
      expect(assertCurrent).toHaveBeenCalledTimes(6);
    } finally {
      clock.mockRestore();
      vi.useRealTimers();
      binding.mockRestore();
    }
  } finally {
    await owner.cleanup(async () => {
      await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [userId]);
      await db.delete(householdMembers).where(eq(householdMembers.userId, userId));
      await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
      await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
    });
  }
}, 30_000);
