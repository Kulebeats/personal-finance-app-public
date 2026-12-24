/**
 * NEW-32: market refresh writes (security prices, the FX rate) are audited in
 * the same database transaction as the write (Rule 9). REAL DB; the quote
 * provider is the only fake.
 *
 * Market data is global, not household data: a scheduled run is attributed to
 * nobody (user and household null); a manual refresh to the member who ran it.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { fxRates, providerFxQuotes, securities, securityPrices, systemRoles, userSystemRoles } from "@shared/schema";
import { db, pool } from "../../db";
import { marketDataService } from "../MarketDataService";
import { a, actors, app, reset, start, stop } from "../../modules/tags/__tests__/completion-r04.tags.fixture";

const quote = vi.hoisted(() => vi.fn());
vi.mock("yahoo-finance2", () => ({ default: class { quote = quote } }));

const SYMBOL = "AUDITMKT";
let securityId: string;

const signed = (call: request.Test) => call.set("Cookie", actors.get("owner")!.cookie)
  .set("X-Capital-Subject", actors.get("owner")!.id).set("X-Capital-Household", a);
const auditRows = async (entityType: string, entityId: string) =>
  (await pool.query("select * from audit_logs where entity_type=$1 and entity_id=$2 order by created_at, id", [entityType, entityId])).rows;
const currentPrice = async () =>
  (await pool.query("select current_price from securities where id=$1", [securityId])).rows[0].current_price as string | null;

/** Only this test's security is quoted; every other seeded symbol fails and stays untouched. */
const quoteOnlyOurs = (price: number) => quote.mockImplementation(async (symbol: string) => {
  if (symbol === SYMBOL) return { symbol, regularMarketPrice: price };
  throw new Error("not under test");
});

const blockAudit = async (entityType: string, entityId?: string) => {
  const scope = entityId ? ` and new.entity_id = '${entityId}'::uuid` : "";
  await pool.query(`create or replace function block_market_audit() returns trigger language plpgsql as $$
    begin
      if new.entity_type = '${entityType}'${scope} then raise exception 'audit blocked for test'; end if;
      return new;
    end $$`);
  await pool.query("create trigger block_market_audit before insert on audit_logs for each row execute function block_market_audit()");
};
const unblockAudit = () => pool.query("drop trigger if exists block_market_audit on audit_logs");

describe("NEW-32 market refresh audit (real DB)", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await reset();
    securityId = randomUUID();
    await db.insert(securities).values({ id: securityId, symbol: SYMBOL, name: "Audit market security", type: "stock", currency: "USD", currentPrice: "10.0000" });
    quote.mockReset();
  });
  afterEach(async () => {
    await unblockAudit();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    await pool.query("delete from audit_logs where entity_id=$1", [securityId]);
    await db.delete(securityPrices).where(eq(securityPrices.securityId, securityId));
    await db.delete(securities).where(eq(securities.id, securityId));
  });
  afterAll(async () => {
    await pool.query("drop function if exists block_market_audit()");
    await stop();
  });

  it("audits a scheduled price refresh with the old and new price and no actor", async () => {
    quoteOnlyOurs(12.5);
    await marketDataService.updateSecurityPrices();

    expect(await currentPrice()).toBe("12.5000");
    const [row, ...rest] = await auditRows("security_price", securityId);
    expect(rest).toHaveLength(0);
    expect(row.action).toBe("UPDATE");
    expect(row.user_id).toBeNull();
    expect(row.household_id).toBeNull();
    expect(row.details).toMatchObject({ symbol: SYMBOL, source: "yahoo_finance" });
    expect(row.details.changes.currentPrice).toEqual({ from: "10.0000", to: "12.5" });
  });

  it("rolls the price update and history row back when the audit insert fails", async () => {
    quoteOnlyOurs(14);
    await blockAudit("security_price");
    const result = await marketDataService.updateSecurityPrices();

    expect(result.failed).toBeGreaterThanOrEqual(1);
    expect(await currentPrice()).toBe("10.0000");
    expect(await db.select().from(securityPrices).where(eq(securityPrices.securityId, securityId))).toHaveLength(0);
    expect(await auditRows("security_price", securityId)).toHaveLength(0);
  });

  describe("FX rate", () => {
    const monday = "1988-02-29";
    const observed = new Date(`${monday}T12:15:00Z`);
    const identity = and(eq(providerFxQuotes.fromCurrency, "USD"), eq(providerFxQuotes.toCurrency, "ZMW"), eq(providerFxQuotes.effectiveDate, monday));
    const mirror = and(eq(fxRates.fromCurrency, "USD"), eq(fxRates.toCurrency, "ZMW"), eq(fxRates.date, monday));
    const readMirrors = async () => (await pool.query<{
      id: string; rate: string; source: string; version: string; tuple: string;
    }>(`
      select id, rate::text, source, xmin::text as version, ctid::text as tuple
      from fx_rates where from_currency = 'USD' and to_currency = 'ZMW' and date = $1 order by id
    `, [monday])).rows;
    let rateIds: string[] = [];

    beforeEach(async () => {
      expect(await db.select().from(providerFxQuotes).where(identity)).toHaveLength(0);
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date("1988-03-03T22:30:00Z"));
      vi.stubEnv("FX_FLOW_MAX_CARRY_DAYS", "3");
      vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Synthetic network boundary")));
      quote.mockResolvedValue({ symbol: "USDZMW=X", regularMarketTime: observed, regularMarketPrice: 20 });
    });
    afterEach(async () => {
      vi.unstubAllEnvs();
      const quotes = await db.select({ id: providerFxQuotes.id }).from(providerFxQuotes).where(identity);
      rateIds = quotes.map((row) => row.id);
      if (rateIds.length) await pool.query("delete from audit_logs where entity_type='fx_rate' and entity_id = any($1::uuid[])", [rateIds]);
      await db.delete(providerFxQuotes).where(identity);
      await db.delete(fxRates).where(mirror);
    });

    it("audits the stored provider rate, with the provider and the date it applies to", async () => {
      expect(await marketDataService.updateFXRates()).toEqual({ success: true, rate: 20 });

      const [fx] = await db.select().from(providerFxQuotes).where(identity);
      const [row, ...rest] = await auditRows("fx_rate", fx.id);
      expect(rest).toHaveLength(0);
      expect(row.user_id).toBeNull();
      expect(row.household_id).toBeNull();
      expect(row.details).toMatchObject({ pair: "USD/ZMW", provider: "yahoo_finance", effectiveDate: monday });
      expect(Number(row.details.rate)).toBe(20);
      expect(row.details.compatibilityMirror).toEqual({
        id: fx.id, providerQuoteId: fx.id, before: null,
        after: { rate: "20.0000", source: "yahoo_finance" },
      });
      expect(await readMirrors()).toMatchObject([{ id: fx.id, rate: "20.0000", source: "yahoo_finance" }]);
    });

    it("refreshes FX for the signed operator and keeps the global share price, history and audit untouched", async () => {
      const owner = actors.get("owner")!.id;
      await db.insert(systemRoles).values({ name: "super_admin" }).onConflictDoNothing();
      const [{ id: roleId }] = await db.select({ id: systemRoles.id }).from(systemRoles).where(eq(systemRoles.name, "super_admin"));
      await db.insert(userSystemRoles).values({ userId: owner, roleId });
      try {
        expect(await db.select().from(fxRates).where(mirror)).toEqual([]);
        await db.insert(securityPrices).values({ securityId, date: monday, price: "10.0000", source: "synthetic" });
        const readShare = async () => ({
          security: await db.select().from(securities).where(eq(securities.id, securityId)),
          history: await db.select().from(securityPrices).where(eq(securityPrices.securityId, securityId)).orderBy(securityPrices.id),
          audit: await auditRows("security_price", securityId),
        });
        const before = await readShare();
        expect(before.security).toMatchObject([{ currentPrice: "10.0000" }]);
        expect(before.history).toMatchObject([{ date: monday, price: "10.0000" }]);
        let fxQuoted = false;
        quote.mockImplementation(async (symbol: string) => {
          if (symbol === "USDZMW=X" && !fxQuoted) {
            fxQuoted = true;
            return { symbol, regularMarketTime: observed, regularMarketPrice: 20 };
          }
          return symbol === SYMBOL ? { symbol, regularMarketPrice: 13 } : { symbol };
        });

        // Keep the signed session on the real clock. Only the real FX service
        // call sees the isolated historical observation date.
        vi.useRealTimers();
        const refresh = marketDataService.updateFXRates.bind(marketDataService);
        const clock = vi.spyOn(marketDataService, "updateFXRates").mockImplementation(async actor => {
          vi.useFakeTimers({ toFake: ["Date"] });
          vi.setSystemTime(new Date(`${monday}T16:00:00Z`));
          try {
            return await refresh(actor);
          } finally {
            vi.useRealTimers();
          }
        });
        let response: request.Response;
        try {
          response = await signed(request(app).post("/api/investments/market/refresh")).expect(200);
        } finally {
          clock.mockRestore();
        }

        expect(response.body).toEqual({
          success: true,
          fx: { success: true, rate: 20 },
          prices: {
            status: "held", reason: "PROVIDER_QUOTE_VALIDATION_PENDING", updated: 0, failed: 0,
            message: "Share price refresh is on hold pending provider quote validation.",
          },
          timestamp: expect.any(String),
        });
        expect(quote.mock.calls).toEqual([["USDZMW=X"]]);
        expect(await readShare()).toEqual(before);

        const [fx] = await db.select().from(providerFxQuotes).where(identity);
        expect(fx).toMatchObject({ provider: "yahoo_finance", effectiveDate: monday, quotedAt: observed });
        expect(Number(fx.rate)).toBe(20);
        expect(await db.select().from(fxRates).where(mirror)).toMatchObject([{
          id: fx.id, rate: "20.0000", source: "yahoo_finance",
        }]);
        expect(await auditRows("fx_rate", fx.id)).toMatchObject([{
          action: "UPDATE", user_id: owner, household_id: null,
          details: { pair: "USD/ZMW", provider: "yahoo_finance", rate: fx.rate, effectiveDate: monday },
        }]);
      } finally {
        await db.delete(userSystemRoles).where(eq(userSystemRoles.userId, owner));
      }
    });

    it("audits an out-of-order observation once without replacing the newer rate", async () => {
      vi.setSystemTime(new Date(`${monday}T16:00:00Z`));
      expect(await marketDataService.updateFXRates()).toEqual({ success: true, rate: 20 });
      const currentMirror = await readMirrors();

      const earlier = new Date(`${monday}T10:00:00Z`);
      const operator = { userId: actors.get("owner")!.id };
      quote.mockResolvedValue({ symbol: "USDZMW=X", regularMarketTime: earlier, regularMarketPrice: 18 });
      expect(await marketDataService.updateFXRates(operator)).toEqual({ success: true, rate: 20 });
      expect(await marketDataService.updateFXRates(operator)).toEqual({ success: true, rate: 20 });

      const quotes = await db.select().from(providerFxQuotes).where(identity).orderBy(providerFxQuotes.quotedAt);
      expect(quotes.map(({ quotedAt }) => quotedAt)).toEqual([earlier, observed]);
      const [older, latest] = quotes;
      expect(await auditRows("fx_rate", older.id)).toMatchObject([{
        action: "UPDATE",
        user_id: operator.userId,
        household_id: null,
        details: { pair: "USD/ZMW", provider: older.provider, rate: older.rate, effectiveDate: monday },
      }]);
      expect(await auditRows("fx_rate", latest.id)).toMatchObject([{
        action: "UPDATE",
        user_id: null,
        household_id: null,
        details: { pair: "USD/ZMW", provider: latest.provider, rate: latest.rate, effectiveDate: monday },
      }]);
      const mirrors = await db.select().from(fxRates).where(mirror);
      expect(mirrors.map(({ rate }) => rate)).toEqual(["20.0000"]);
      expect(await readMirrors()).toEqual(currentMirror);
    });

    it.each(["missing", "changed"] as const)("audits and rolls back a %s mirror on exact quote replay", async state => {
      vi.setSystemTime(new Date(`${monday}T16:00:00Z`));
      const rate = 20.12345;
      quote.mockResolvedValue({ symbol: "USDZMW=X", regularMarketTime: observed, regularMarketPrice: rate });
      expect(await marketDataService.updateFXRates()).toEqual({ success: true, rate });
      const [approved] = await db.select().from(providerFxQuotes).where(identity);
      expect(approved.rate).toBe("20.123450000000");
      const originalAudit = await auditRows("fx_rate", approved.id);
      expect(originalAudit).toHaveLength(1);

      const stale = { rate: "19.0000", source: "exchangerate_api" };
      if (state === "missing") await db.delete(fxRates).where(eq(fxRates.id, approved.id));
      else await db.update(fxRates).set(stale).where(eq(fxRates.id, approved.id));
      const before = await readMirrors();
      if (state === "missing") expect(before).toEqual([]);
      else expect(before).toMatchObject([{ id: approved.id, ...stale }]);

      const actor = state === "changed" ? { userId: actors.get("owner")!.id } : undefined;
      await blockAudit("fx_rate", approved.id);
      try {
        expect(await marketDataService.updateFXRates(actor)).toEqual({ success: false, rate: null });
        expect(await readMirrors()).toEqual(before);
        expect(await auditRows("fx_rate", approved.id)).toEqual(originalAudit);
      } finally {
        await unblockAudit();
      }

      expect(await marketDataService.updateFXRates(actor)).toEqual({ success: true, rate });
      const after = await readMirrors();
      expect(after).toMatchObject([{ id: approved.id, rate: "20.1235", source: "yahoo_finance" }]);
      const repairedAudit = await auditRows("fx_rate", approved.id);
      expect(repairedAudit).toHaveLength(2);
      expect(repairedAudit.find(row => row.id === originalAudit[0].id)).toEqual(originalAudit[0]);
      expect(repairedAudit.find(row => row.id !== originalAudit[0].id)).toMatchObject({
        action: "UPDATE", user_id: actor?.userId ?? null, household_id: null,
        details: {
          event: "fx_compatibility_mirror_repaired", pair: "USD/ZMW", effectiveDate: monday,
          compatibilityMirror: {
            id: approved.id, providerQuoteId: approved.id, before: state === "missing" ? null : stale,
            after: { rate: "20.1235", source: "yahoo_finance" },
          },
        },
      });
      expect(await db.select().from(providerFxQuotes).where(identity)).toEqual([approved]);

      // The stored mirror is already the rounded value, even though the quote is more precise.
      expect(await marketDataService.updateFXRates(actor)).toEqual({ success: true, rate });
      expect(await readMirrors()).toEqual(after);
      expect(await auditRows("fx_rate", approved.id)).toEqual(repairedAudit);
    });

    it("keeps fresh observation and mirror repair separate when an older quote arrives", async () => {
      expect(await marketDataService.updateFXRates()).toEqual({ success: true, rate: 20 });
      const [newer] = await db.select().from(providerFxQuotes).where(identity);
      const [originalAudit] = await auditRows("fx_rate", newer.id);
      await db.delete(fxRates).where(eq(fxRates.id, newer.id));

      const actor = { userId: actors.get("owner")!.id };
      const earlier = new Date(`${monday}T10:00:00Z`);
      quote.mockResolvedValue({ symbol: "USDZMW=X", regularMarketTime: earlier, regularMarketPrice: 18 });
      expect(await marketDataService.updateFXRates(actor)).toEqual({ success: true, rate: 20 });

      const [older, latest] = await db.select().from(providerFxQuotes).where(identity).orderBy(providerFxQuotes.quotedAt);
      expect(older.quotedAt).toEqual(earlier);
      expect(latest).toEqual(newer);
      const olderAudit = await auditRows("fx_rate", older.id);
      expect(olderAudit).toMatchObject([{ user_id: actor.userId, household_id: null, details: { rate: older.rate } }]);
      expect(olderAudit[0].details).not.toHaveProperty("compatibilityMirror");
      const newerAudits = await auditRows("fx_rate", newer.id);
      expect(newerAudits).toHaveLength(2);
      expect(newerAudits.find(row => row.id === originalAudit.id)).toEqual(originalAudit);
      expect(newerAudits.find(row => row.id !== originalAudit.id)).toMatchObject({
        user_id: actor.userId, household_id: null,
        details: { event: "fx_compatibility_mirror_repaired", compatibilityMirror: { providerQuoteId: newer.id } },
      });
      expect(await readMirrors()).toMatchObject([{ id: newer.id, rate: "20.0000" }]);
    });

    it.each(["manual", "legacy provider label", "foreign pair", "foreign date"] as const)(
      "leaves a %s mirror untouched",
      async state => {
        expect(await marketDataService.updateFXRates()).toEqual({ success: true, rate: 20 });
        const [approved] = await db.select().from(providerFxQuotes).where(identity);
        const approvedAudit = await auditRows("fx_rate", approved.id);
        await db.delete(fxRates).where(eq(fxRates.id, approved.id));
        const id = state === "manual" ? approved.id : randomUUID();
        const source = state === "manual" ? "manual" : "yahoo_finance";
        const foreignDate = "1988-02-28";
        try {
          if (state === "foreign pair" || state === "foreign date") {
            await db.insert(providerFxQuotes).values({
              id, fromCurrency: "USD", toCurrency: state === "foreign pair" ? "EUR" : "ZMW",
              provider: "yahoo_finance", rate: "2",
              effectiveDate: state === "foreign date" ? foreignDate : monday, validThrough: monday,
              quotedAt: state === "foreign date" ? new Date(`${foreignDate}T12:15:00Z`) : observed,
            });
          }
          await db.insert(fxRates).values({ id, fromCurrency: "USD", toCurrency: "ZMW", date: monday, rate: "8", source });
          const before = await readMirrors();
          expect(before).toMatchObject([{ id, rate: "8.0000", source }]);
          expect(await marketDataService.updateFXRates()).toEqual({ success: true, rate: 20 });
          expect(await readMirrors()).toEqual(before);
          expect(await auditRows("fx_rate", approved.id)).toEqual(approvedAudit);
          if (id !== approved.id) expect(await auditRows("fx_rate", id)).toEqual([]);
        } finally {
          if (id !== approved.id) {
            await pool.query("delete from audit_logs where entity_type='fx_rate' and entity_id=$1", [id]);
            await db.delete(fxRates).where(eq(fxRates.id, id));
            await db.delete(providerFxQuotes).where(eq(providerFxQuotes.id, id));
          }
        }
      },
    );

    it("rolls the provider quote and the rate mirror back when the audit insert fails", async () => {
      await blockAudit("fx_rate");
      expect(await marketDataService.updateFXRates()).toEqual({ success: false, rate: null });

      expect(await db.select().from(providerFxQuotes).where(identity)).toHaveLength(0);
      expect(await db.select().from(fxRates).where(mirror)).toHaveLength(0);
    });
  });
});
