// A-47 (P0 privacy): the net-worth report's stored history and breakdown show
// each viewer only the accounts that viewer may see now. A peer (owner or
// admin role included) never sees another member's private savings, neither
// in a total nor in the by-type breakdown, and no two figures it is given
// differ by the private amount. Real HTTP + Postgres + worker.
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import Decimal from "decimal.js";
import { and, eq, inArray } from "drizzle-orm";
import { db, pool } from "../../../db";
import { accounts, fxRates, netWorthSnapshots, users } from "@shared/schema";
import { getTestApp } from "../../../__tests__/fixtures";
import { hashPassword } from "../../../auth";
import { createFXRateRepository, createFXRateService, setGlobalFXService } from "../../../core/calculations";
import { analyticsCache } from "../../../services/AnalyticsCache";
import { calendarClock } from "../../../services/householdCalendarToday";
import { snapshotWorker } from "../../../jobs/snapshotWorker";
import * as viewerSnapshots from "../../../repositories/reports/netWorthViewerSnapshots";

type Role = "owner" | "admin" | "member";
const householdId = randomUUID(), sharedId = randomUUID(), privateId = randomUUID();
const people = new Map<Role, { id: string; headers: Record<string, string> }>();
const tag = randomUUID().replaceAll("-", "").slice(0, 12);
const password = "SyntheticA47Worth123!";
const now = new Date();
const today = now.toISOString().slice(0, 10);
// The earlier capture must be in a different month for the changes endpoint.
const earlier = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)).toISOString().slice(0, 10);
const range = { from: earlier, to: today };
const zmw = (amount: string) => ({ amount, currency: "ZMW" });
let app: Awaited<ReturnType<typeof getTestApp>>;

async function netWorth(role: Role) {
  await analyticsCache.invalidateHousehold(householdId);
  return (await request(app).get("/api/reports/net-worth").set(people.get(role)!.headers).query(range).expect(200)).body;
}

async function netWorthChanges(role: Role) {
  return (await request(app).get("/api/reports/net-worth/changes").set(people.get(role)!.headers).query(range).expect(200)).body;
}
const breakdown = (body: { data: { breakdown?: { assetsByType: Array<{ type: string; value: unknown }> } } }) =>
  body.data.breakdown?.assetsByType ?? [];
const netWorthLine = (body: { data: { series: Array<{ id: string; data: unknown[] }> } }) =>
  body.data.series.find((line) => line.id === "Net Worth")!.data;

/** Every money amount the response carries, wherever it sits. */
function amounts(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(amounts);
  if (!value || typeof value !== "object") return [];
  const record = value as Record<string, unknown>;
  const own = typeof record.amount === "string" && typeof record.currency === "string" ? [record.amount] : [];
  return [...own, ...Object.values(record).flatMap(amounts)];
}
/** The hidden amount is neither returned nor the difference of any two returned figures. */
function expectNotDerivable(body: unknown, hidden: string) {
  const seen = Array.from(new Set(amounts(body)));
  expect(seen.length).toBeGreaterThan(0);
  for (const a of seen) {
    expect(new Decimal(a).abs().eq(hidden), `returned ${a}`).toBe(false);
    for (const b of seen) expect(new Decimal(a).minus(b).abs().eq(hidden), `${a} - ${b}`).toBe(false);
  }
}

describe("A-47 net-worth history and breakdown follow current account visibility", () => {
  beforeAll(async () => {
    app = await getTestApp();
    setGlobalFXService(createFXRateService(createFXRateRepository(db, fxRates), { cacheTtlSeconds: 300, baseCurrency: "ZMW", fallbackDays: 30 }));
    await pool.query("INSERT INTO households (id, name, currency) VALUES ($1, 'Synthetic A-47 history', 'ZMW')", [householdId]);
    const passwordHash = await hashPassword(password);
    for (const role of ["owner", "admin", "member"] as const) {
      const id = randomUUID(), email = `a47-${role}-${tag}@example.invalid`;
      await db.insert(users).values({ id, email, username: `a47-${role}-${tag}`, passwordHash, emailVerified: true });
      await pool.query("INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, $3)", [householdId, id, role]);
      const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
      people.set(role, { id, headers: { Cookie: (login.headers["set-cookie"] as unknown as string[]).join("; "),
        "X-Capital-Subject": id, "X-Capital-Household": householdId } });
    }
    // A shared K100 checking account (the owner's) and the admin's private K777 savings.
    await db.insert(accounts).values([
      { id: sharedId, householdId, ownerUserId: people.get("owner")!.id, name: "A47 shared checking", type: "checking",
        currency: "ZMW", isAsset: true, isPrivate: false, initialBalance: "100.00", balance: "100.00" },
      { id: privateId, householdId, ownerUserId: people.get("admin")!.id, name: "A47 private savings", type: "savings",
        currency: "ZMW", isAsset: true, isPrivate: true, initialBalance: "777.00", balance: "777.00" },
    ]);
    // The daily worker stores the household's capture, private savings included,
    // and an earlier capture of the same accounts sits in the prior month.
    expect(await snapshotWorker.processHousehold(householdId)).toBe(true);
    const [captured] = await db.select().from(netWorthSnapshots).where(eq(netWorthSnapshots.householdId, householdId));
    expect(captured).toMatchObject({ netWorth: "877.00", assetsByType: { checking: "100.00", savings: "777.00" } });
    const { id: _id, createdAt: _createdAt, ...copy } = captured;
    await db.insert(netWorthSnapshots).values({ ...copy, date: earlier,
      provenance: { ...(captured.provenance as Record<string, unknown>), captureId: randomUUID(), date: earlier } });
  }, 60_000);

  afterAll(async () => {
    for (const table of ["net_worth_snapshots", "audit_logs", "outbox_events"]) {
      await pool.query(`DELETE FROM ${table} WHERE household_id = $1`, [householdId]);
    }
    await db.delete(accounts).where(eq(accounts.householdId, householdId));
    await pool.query("DELETE FROM household_members WHERE household_id = $1", [householdId]);
    await pool.query("DELETE FROM households WHERE id = $1", [householdId]);
    const ids = Array.from(people.values(), ({ id }) => id);
    for (const id of ids) await pool.query('DELETE FROM "session" WHERE sess->>\'userId\'=$1', [id]);
    await pool.query("DELETE FROM security_audit_logs WHERE user_id = ANY($1::uuid[])", [ids]);
    if (ids.length) await db.delete(users).where(inArray(users.id, ids));
  });

  it("an owner peer sees only the shared K100 in the stored history and breakdown", async () => {
    const body = await netWorth("owner");
    expect(body.data.historyCoverage).toBe("snapshots");
    expect(body.data.latest).toMatchObject({ date: today, netWorth: zmw("100.00"), assets: zmw("100.00"), liabilities: zmw("0.00") });
    expect(netWorthLine(body)).toEqual([{ x: earlier, y: zmw("100.00") }, { x: today, y: zmw("100.00") }]);
    expect(breakdown(body)).toEqual([{ type: "checking", value: zmw("100.00") }]);
    // Nothing in the response carries the private amount, the household total,
    // or two figures that differ by the private amount.
    expect(JSON.stringify(body)).not.toMatch(/"(777|877)\.00"/);
    expectNotDerivable(body, "777.00");
  });

  it("the private account's owner sees their own savings in the same history", async () => {
    const body = await netWorth("admin");
    expect(body.data.historyCoverage).toBe("snapshots");
    expect(body.data.latest).toMatchObject({ netWorth: zmw("877.00"), assets: zmw("877.00") });
    expect(netWorthLine(body)).toEqual([{ x: earlier, y: zmw("877.00") }, { x: today, y: zmw("877.00") }]);
    expect(breakdown(body)).toEqual(expect.arrayContaining([
      { type: "checking", value: zmw("100.00") }, { type: "savings", value: zmw("777.00") },
    ]));
    expect(breakdown(body)).toHaveLength(2);
  });

  it.each(["GET", "POST"] as const)("%s custom net worth keeps each viewer's recorded balances inside the requested dates", async method => {
    const readChart = async (role: Role, dates: typeof range) => {
      const params = { ...dates, chartType: "line", primaryMetric: "netWorth", period: "monthly" };
      const req = method === "GET"
        ? request(app).get("/api/reports/custom").query(params)
        : request(app).post("/api/reports/custom").send(params);
      const { body } = await req.set(people.get(role)!.headers).expect(200);
      expect(body.success).toBe(true);
      return body.data;
    };

    const yearBeforeCaptures = Number(earlier.slice(0, 4)) - 1;
    const priorYear = { from: `${yearBeforeCaptures}-01-01`, to: `${yearBeforeCaptures}-12-31` };
    for (const [role, balance] of [["owner", 100], ["admin", 877]] as const) {
      const recorded = await readChart(role, range);
      expect(recorded.config).toMatchObject({ primaryMetric: "netWorth", period: "monthly" });
      expect(recorded.data).toEqual([{ label: earlier, primary: balance }, { label: today, primary: balance }]);
      expect(recorded.netWorth).toEqual({
        status: "recorded", asOf: today, value: zmw(balance.toFixed(2)), change: { from: earlier, amount: zmw("0.00") },
      });
      expect(recorded.totals).toEqual({ primary: balance, average: balance });

      const absent = await readChart(role, priorYear);
      expect(absent.data).toEqual([]);
      expect(absent.netWorth).toEqual({ status: "not_recorded", asOf: null, value: null, change: null });
      expect(absent.totals).toEqual({ primary: 0 });
      expect(amounts(absent)).toEqual([]);
    }
  }, 60_000);

  it("a member peer's own-scope report never carries the private savings", async () => {
    const body = await netWorth("member");
    expect(JSON.stringify(body)).not.toMatch(/"(777|877)\.00"/);
    expectNotDerivable(body, "777.00");
  });

  it("uses one viewer snapshot for both comparison periods as a peer account becomes private", async () => {
    const year = Number(today.slice(0, 4));
    const priorDay = `${year - 1}-01-01`;
    const priorId = randomUUID();
    const header = people.get("owner")!.headers;
    const params = { from: `${year}-01-01`, to: `${year}-12-31`, chartType: "line", primaryMetric: "netWorth", showComparison: "true" };
    const [captured] = await db.select().from(netWorthSnapshots)
      .where(and(eq(netWorthSnapshots.householdId, householdId), eq(netWorthSnapshots.date, today)));
    const [startingAccount] = await db.select({ isPrivate: accounts.isPrivate }).from(accounts).where(eq(accounts.id, privateId));
    expect(startingAccount.isPrivate).toBe(true);
    const { id: _id, createdAt: _createdAt, ...copy } = captured;
    const realRead = viewerSnapshots.readViewerSnapshots;
    const read = vi.spyOn(viewerSnapshots, "readViewerSnapshots");
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date(`${today}T12:00:00Z`));
    try {
      await db.insert(netWorthSnapshots).values({ ...copy, id: priorId, date: priorDay,
        provenance: { ...(captured.provenance as Record<string, unknown>), captureId: randomUUID(), date: priorDay } });
      await db.update(accounts).set({ isPrivate: false }).where(eq(accounts.id, privateId));
      const flipAfterRead = async (...args: Parameters<typeof realRead>) => {
        const rows = await realRead(...args);
        // Commit the visibility change after the first history read but before the chart is returned.
        await db.update(accounts).set({ isPrivate: true }).where(eq(accounts.id, privateId));
        return rows;
      };
      read.mockImplementationOnce(flipAfterRead);

      const run = async (scope?: "mine") => (await request(app).get("/api/reports/custom").set(header)
        .query(scope ? { ...params, scope } : params).expect(200)).body.data;
      const before = await run();
      expect(read).toHaveBeenCalledTimes(1);
      expect(before.comparison).toMatchObject({ current: { asOf: today, value: zmw("877.00") }, previous: { asOf: priorDay, value: zmw("877.00") } });
      expect(before.totals.primary).toBe(877);

      const after = await run();
      expect(read).toHaveBeenCalledTimes(2);
      expect(after.comparison).toMatchObject({ current: { asOf: today, value: zmw("100.00") }, previous: { asOf: priorDay, value: zmw("100.00") } });
      expect(after.totals.primary).toBe(100);
      expectNotDerivable(after, "777.00");

      const currentOnly = await run("mine");
      expect(read).toHaveBeenCalledTimes(2);
      expect(currentOnly.netWorth).toEqual({ status: "live", asOf: today, value: zmw("100.00"), change: null });
      expect(currentOnly.comparison).toBeNull();
      expect(currentOnly.data).toEqual([]);
      expect(currentOnly.totals).toEqual({ primary: 0 });

      await db.update(accounts).set({ isPrivate: false }).where(eq(accounts.id, privateId));
      read.mockImplementationOnce(flipAfterRead);
      const annual = async () => (await request(app).get("/api/reports/annual").set(header)
        .query({ year, compareYear: year - 1, scope: "household" }).expect(200)).body.data;

      const annualBefore = await annual();
      expect(read).toHaveBeenCalledTimes(3);
      expect(annualBefore.netWorthInYear).toMatchObject({ status: "recorded", asOf: today, value: zmw("877.00") });
      expect(annualBefore.comparison.netWorthChangePct).toBe(0);
      expect(annualBefore.comparison.noBasis).not.toContain("netWorth");

      const annualAfter = await annual();
      expect(read).toHaveBeenCalledTimes(4);
      expect(annualAfter.netWorthInYear).toMatchObject({ status: "recorded", asOf: today, value: zmw("100.00") });
      expect(annualAfter.comparison.netWorthChangePct).toBe(0);
      expect(annualAfter.comparison.noBasis).not.toContain("netWorth");
      expectNotDerivable(annualAfter, "777.00");
    } finally {
      read.mockRestore();
      clock.mockRestore();
      await db.update(accounts).set({ isPrivate: startingAccount.isPrivate }).where(eq(accounts.id, privateId));
      await db.delete(netWorthSnapshots).where(eq(netWorthSnapshots.id, priorId));
    }
  }, 60_000);

  it("after a later privacy change, the earlier history follows today's visibility", async () => {
    const before = await netWorthChanges("admin");
    expect(before.data.periods).toEqual([expect.objectContaining({ startNetWorth: zmw("877.00"), endNetWorth: zmw("877.00") })]);

    // The owner makes the shared checking private after both captures.
    await db.update(accounts).set({ isPrivate: true }).where(eq(accounts.id, sharedId));
    try {
      const changes = await netWorthChanges("admin");
      expect(changes.data.periods).toEqual([expect.objectContaining({ startNetWorth: zmw("777.00"), endNetWorth: zmw("777.00") })]);
      expectNotDerivable(changes, "100.00");

      const admin = await netWorth("admin");
      expect(admin.data.latest).toMatchObject({ netWorth: zmw("777.00") });
      expect(netWorthLine(admin)).toEqual([{ x: earlier, y: zmw("777.00") }, { x: today, y: zmw("777.00") }]);
      expect(breakdown(admin)).toEqual([{ type: "savings", value: zmw("777.00") }]);
      expect(JSON.stringify(admin)).not.toMatch(/"(877|100)\.00"/);
      expectNotDerivable(admin, "100.00");

      const owner = await netWorth("owner");
      expect(owner.data.latest).toMatchObject({ netWorth: zmw("100.00") });
      expect(netWorthLine(owner)).toEqual([{ x: earlier, y: zmw("100.00") }, { x: today, y: zmw("100.00") }]);
      expect(breakdown(owner)).toEqual([{ type: "checking", value: zmw("100.00") }]);
      expect(JSON.stringify(owner)).not.toMatch(/"(777|877)\.00"/);
      expectNotDerivable(owner, "777.00");
    } finally {
      await db.update(accounts).set({ isPrivate: false }).where(eq(accounts.id, sharedId));
    }
  });

  it("a peer's soft-deleted private account still counts as hidden in the stored history", async () => {
    await db.update(accounts).set({ deletedAt: new Date() }).where(eq(accounts.id, privateId));
    try {
      const owner = await netWorth("owner");
      expect(JSON.stringify(owner)).not.toMatch(/"(777|877)\.00"/);
      expectNotDerivable(owner, "777.00");
    } finally {
      await db.update(accounts).set({ deletedAt: null }).where(eq(accounts.id, privateId));
    }
  });
});
