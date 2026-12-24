import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";
import type { ReportsCustomResponse, ReportsSpendingTrendResponse } from "@shared/reports";
import { auditLogs, householdMembers, merchants, securityAuditLogs, transactions, users } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { AnalyticsCache, analyticsCache } from "../../../services/AnalyticsCache";

type Actor = Pick<SignedHousehold, "app" | "headers" | "householdId" | "userId">;
const dateRange = { from: "2026-02-01", to: "2026-02-28", scope: "household" };
const chartQuery = { ...dateRange, chartType: "bar", primaryMetric: "expenses", groupBy: "merchant" };
const trendQuery = { ...dateRange, interval: "month", compare: "none", includePending: false, includeTransfers: false };
const money = (amount: string) => ({ amount, currency: "ZMW" });

async function reports(actor: Actor) {
  const chartGet = await request(actor.app).get("/api/reports/custom").set(actor.headers).query(chartQuery).expect(200);
  const chartPost = await request(actor.app).post("/api/reports/custom").set(actor.headers).send(chartQuery).expect(200);
  const trend = await request(actor.app).get("/api/reports/spending/trend").set(actor.headers).query(trendQuery).expect(200);
  for (const response of [chartGet, chartPost, trend]) expect(response.body.success).toBe(true);
  return {
    charts: [chartGet.body.data, chartPost.body.data] as ReportsCustomResponse[],
    trend: trend.body.data as ReportsSpendingTrendResponse,
  };
}

type ReportSet = Awaited<ReturnType<typeof reports>>;
type CachedReport = { data: unknown; generatedAt?: string };

function warmBackend(actor: Actor, previous: ReportSet) {
  const chart = previous.charts[0];
  const priorReads = new Map<string, CachedReport>([
    ["customChart", { data: chart, generatedAt: chart.generatedAt }],
    ["spendingTrend", { data: previous.trend, generatedAt: previous.trend.generatedAt }],
  ]);
  const stored = new Map<string, unknown>();
  const read = vi.fn((key: string) => {
    const [, endpoint, householdId, userId] = key.split(":");
    const previousRead = householdId === actor.householdId && userId === actor.userId
      ? priorReads.get(endpoint)
      : undefined;
    return previousRead ?? stored.get(key) ?? null;
  });
  const write = vi.fn((key: string, value: unknown) => { stored.set(key, value); });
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
  return { cache, read, write, assertCurrent };
}

describe("FIN-05 signed custom chart and spending trend live eligibility", () => {
  it.each(["custody", "hideTransactions"] as const)("ignores prior warm results after a peer changes %s", async change => {
    const owner = await createSignedHousehold("fin05-live-chart-owner", "ZMW");
    const userId = randomUUID();
    try {
      const email = `fin05-live-chart-admin-${userId}@example.invalid`;
      const password = "SyntheticFin05ChartAdmin123!";
      await db.insert(users).values({
        id: userId, email, username: `chart-admin-${userId}`, passwordHash: await hashPassword(password), emailVerified: true,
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
      const visibleAccount = await insertAccount(owner);
      const withdrawnAccount = await insertAccount(owner);
      const keep = { groupKey: randomUUID(), label: "Visible chart merchant", primary: 10.25 };
      const withdraw = { groupKey: randomUUID(), label: "Withdrawn chart merchant", primary: 40.5 };
      await db.insert(merchants).values([keep, withdraw].map(item => ({
        id: item.groupKey, name: item.label, householdId: owner.householdId,
      })));
      const expense = { householdId: owner.householdId, ownerUserId: owner.userId, type: "expense" as const,
        currency: "ZMW", date: "2026-02-10", name: "Synthetic chart expense" };
      await db.insert(transactions).values([
        { ...expense, accountId: visibleAccount, merchantId: keep.groupKey, amount: "10.25" },
        { ...expense, accountId: withdrawnAccount, merchantId: withdraw.groupKey, amount: "40.50" },
      ]);

      const before = await reports(reader);
      for (const chart of before.charts) {
        expect(chart.data).toEqual([withdraw, keep]);
        expect(chart.totals.primary).toBe(50.75);
        expect(chart.generatedAt).toEqual(expect.any(String));
      }
      expect(before.trend.totals.current).toEqual(money("50.75"));
      expect(before.trend.series).toEqual([{ date: "2026-02-01", current: money("50.75") }]);
      expect(before.trend.generatedAt).toEqual(expect.any(String));

      const { cache, read, write, assertCurrent } = warmBackend(reader, before);
      // Prove the same adapter can produce a cache hit without depending on another report staying cached.
      const controlParams = { scope: "household", userId, fixture: "chart-warm-backend-control" };
      const computeControl = vi.fn(async () => ({ control: "warm" }));
      const control = await cache.getOrCompute("dashboard", owner.householdId, controlParams, computeControl);
      await expect(cache.getOrCompute("dashboard", owner.householdId, controlParams, computeControl)).resolves.toEqual(control);
      expect(computeControl).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledTimes(1);
      read.mockClear();
      write.mockClear();
      assertCurrent.mockClear();

      const binding = vi.spyOn(analyticsCache, "getOrCompute").mockImplementation(cache.getOrCompute.bind(cache));
      try {
        const accountUrl = `/api/accounts/${withdrawnAccount}`;
        const updated = change === "custody"
          ? await request(owner.app).put(accountUrl).set(owner.headers).send({ isPrivate: true }).expect(200)
          : await request(owner.app).patch(`${accountUrl}/settings`).set(owner.headers).send({ hideTransactions: true }).expect(200);
        expect(updated.body.data).toMatchObject({
          id: withdrawnAccount, ...(change === "custody" ? { isPrivate: true } : { hideTransactions: true }),
        });

        const after = await reports(reader);
        for (const chart of after.charts) {
          expect(chart.data).toEqual([keep]);
          expect(chart.totals.primary).toBe(10.25);
        }
        expect(after.trend.totals.current).toEqual(money("10.25"));
        expect(after.trend.series).toEqual([{ date: "2026-02-01", current: money("10.25") }]);
        expect(assertCurrent).toHaveBeenCalledTimes(6);
        expect(read).not.toHaveBeenCalled();
        expect(write).not.toHaveBeenCalled();
      } finally {
        binding.mockRestore();
      }
    } finally {
      await owner.cleanup(async () => {
        await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [userId]);
        await db.delete(householdMembers).where(eq(householdMembers.userId, userId));
        await db.delete(auditLogs).where(eq(auditLogs.userId, userId));
        await db.delete(securityAuditLogs).where(eq(securityAuditLogs.userId, userId));
        await db.delete(users).where(eq(users.id, userId));
      });
    }
  }, 30_000);
});
