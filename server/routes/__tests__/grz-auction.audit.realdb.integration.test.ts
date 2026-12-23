import { randomUUID } from "node:crypto";
import request from "supertest";
import { and, eq, inArray, or } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { auditLogs, grzAuctionResults } from "@shared/schema";
import { db, pool } from "../../db";
import { a, actors, app, b, start, stop } from "../../modules/tags/__tests__/completion-r04.tags.fixture";

const resultsPath = "/api/investments/grz/auctions/results";
const auctionDate = "2026-01-07";
const securityType = "BOND";
const amountAccepted = "765.40";
const weightedAvgYield = 12.34567;
const storedYield = "12.3457";
const eventType = "grz_auction_result";

function signed(method: "get" | "post", role: "admin" | "member" | "outsider") {
  const actor = actors.get(role)!;
  return request(app)[method](resultsPath).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", role === "outsider" ? b : a);
}

function auction(tenor: string) {
  return { auctionDate, securityType, tenor, amountAccepted, weightedAvgYield };
}

function readAsBystander(tenor: string) {
  return signed("get", "outsider").query({ securityType, tenor }).expect(200);
}

describe("NEW-32 manual GRZ auction result audit", () => {
  beforeAll(start, 30_000);
  afterAll(stop);

  it("rolls back the result when its CREATE audit fails and books the same auction once on retry", async () => {
    const suffix = randomUUID().replaceAll("-", "");
    const [target, bystander, denied] = ["T", "B", "D"].map(prefix => `W6${prefix}${suffix.slice(0, 16)}`);
    const fault = `w6_auction_${suffix}`, witness = `${fault}_seen`;
    const adminId = actors.get("admin")!.id;
    const actorIds = [...actors.values()].map(actor => actor.id);
    const ownedAuctions = and(eq(grzAuctionResults.auctionDate, auctionDate),
      eq(grzAuctionResults.securityType, securityType), inArray(grzAuctionResults.tenor, [target, bystander, denied]));
    const ownedAudits = (resultIds: string[]) => and(eq(auditLogs.entityType, eventType),
      or(inArray(auditLogs.userId, actorIds), inArray(auditLogs.entityId, resultIds)));
    const snapshot = async () => {
      const results = await db.select().from(grzAuctionResults).where(ownedAuctions).orderBy(grzAuctionResults.id);
      const audits = await db.select().from(auditLogs).where(ownedAudits(results.map(row => row.id))).orderBy(auditLogs.id);
      return { results, audits };
    };
    const stored = (tenor: string, id: string) => ({ ...auction(tenor), id, weightedAvgYield: storedYield });
    const audit = (tenor: string, id: string) => ({ userId: adminId, householdId: null, action: "CREATE",
      entityType: eventType, entityId: id, details: { newValue: auction(tenor) } });

    expect(await snapshot()).toEqual({ results: [], audits: [] });
    try {
      try {
        // Fail at commit only after observing the target result in this transaction.
        // The sequence records that the intended audit was reached despite rollback.
        await pool.query(`
          CREATE SEQUENCE public.${witness};
          CREATE FUNCTION public.${fault}() RETURNS trigger
          LANGUAGE plpgsql SET search_path=pg_catalog, pg_temp AS $body$
          BEGIN
            IF NOT EXISTS (SELECT 1 FROM public.grz_auction_results r
              WHERE r.id=NEW.entity_id AND r.auction_date='${auctionDate}'::date
                AND r.security_type='${securityType}' AND r.tenor='${target}'
                AND r.amount_accepted=${amountAccepted}::numeric AND r.weighted_avg_yield=${storedYield}::numeric) THEN
              RAISE EXCEPTION 'Synthetic auction result did not reach the audit fault';
            END IF;
            PERFORM nextval('public.${witness}'::regclass);
            RAISE EXCEPTION 'Synthetic auction audit refusal' USING ERRCODE='23514';
          END;
          $body$;
          CREATE CONSTRAINT TRIGGER ${fault} AFTER INSERT ON public.audit_logs
            DEFERRABLE INITIALLY DEFERRED FOR EACH ROW
            WHEN (NEW.entity_type='${eventType}' AND NEW.action='CREATE' AND NEW.user_id='${adminId}'::uuid
              AND NEW.details->'newValue'->>'tenor'='${target}'
              AND NEW.details->'newValue'->>'auctionDate'='${auctionDate}'
              AND NEW.details->'newValue'->>'securityType'='${securityType}')
            EXECUTE FUNCTION public.${fault}();
        `);

        const other = await signed("post", "admin").send(auction(bystander)).expect(201);
        const otherId: string = other.body.data.id;
        const before = await snapshot();
        expect(before.results).toMatchObject([stored(bystander, otherId)]);
        expect(before.audits).toMatchObject([audit(bystander, otherId)]);
        expect((await readAsBystander(bystander)).body).toEqual({ success: true, data: [other.body.data] });

        const response = await signed("post", "admin").send(auction(target));
        const { rows } = await pool.query<{ last_value: string; is_called: boolean }>(
          `SELECT last_value::text, is_called FROM public.${witness}`);
        const after = await snapshot();
        const visible = await readAsBystander(target);
        expect({ status: response.status, response: response.body, witness: rows, after, visible: visible.body })
          .toEqual({
            status: 500,
            response: { success: false, error: { code: "INTERNAL_ERROR",
              message: "An internal error occurred. Please try again." } },
            witness: [{ last_value: "1", is_called: true }],
            after: before,
            visible: { success: true, data: [] },
          });
        expect((await readAsBystander(bystander)).body).toEqual({ success: true, data: [other.body.data] });
      } finally {
        await pool.query(`
          DROP TRIGGER IF EXISTS ${fault} ON public.audit_logs;
          DROP FUNCTION IF EXISTS public.${fault}();
          DROP SEQUENCE IF EXISTS public.${witness};
        `);
      }

      const retry = await signed("post", "admin").send(auction(target)).expect(201);
      const id: string = retry.body.data.id;
      const committed = await snapshot();
      expect(retry.body.data).toMatchObject(stored(target, id));
      expect(committed.results).toHaveLength(2);
      expect(committed.results.filter(row => row.id === id)).toMatchObject([stored(target, id)]);
      expect(committed.audits).toHaveLength(2);
      expect(committed.audits.filter(row => row.entityId === id)).toMatchObject([audit(target, id)]);
      expect((await readAsBystander(target)).body).toEqual({ success: true, data: [retry.body.data] });

      // A duplicate hits the existing unique key and can neither post nor audit.
      await signed("post", "admin").send(auction(target)).expect(500);
      await signed("post", "member").send(auction(denied)).expect(403);
      expect(await snapshot()).toEqual(committed);
    } finally {
      const results = await db.select({ id: grzAuctionResults.id }).from(grzAuctionResults).where(ownedAuctions);
      await db.delete(auditLogs).where(ownedAudits(results.map(row => row.id)));
      await db.delete(grzAuctionResults).where(ownedAuctions);
    }
  }, 30_000);
});
