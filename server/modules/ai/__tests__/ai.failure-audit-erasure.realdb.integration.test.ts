/**
 * Codex B6 (#52 follow-up), real Postgres and the real HTTP routes: a Thandi
 * request that fails after its actor was erased writes one content-free
 * `ai_query` failure audit row.
 *
 * The provider stage is held open, the member is erased through the real
 * signed erasure (committed), and only then does the stage fail. The failure
 * audit (ai.exchange-settlement.ts `writeFailureAudit`) must read the
 * committed membership and erasure under its locks, and the row it stores must
 * carry both flags and none of the question or the diagnostic.
 */
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { auditLogs } from "@shared/schema";
import { db } from "../../../db";
import { ProviderOrchestrator } from "../ai.provider-orchestrator";
import {
  chat,
  deferred,
  newKey,
  startR17Harness,
  stopR17Harness,
  stubProviders,
  type R17Harness,
  within,
} from "./completion-r17.realdb.fixture";
import { password } from "./ai.cache-privacy.fixture";

const QUESTION = "How much was SYNTHETIC_QUERY spending?";
const SENTINELS = /SYNTHETIC_QUERY|SYNTHETIC_ERROR_MESSAGE|SYNTHETIC_THROWER_NAME/;
let harness: R17Harness;

type Actor = R17Harness["fixture"]["owner"];

async function erase(app: R17Harness["app"], actor: Actor): Promise<void> {
  await request(app).post("/api/settings/security/step-up").set("Cookie", actor.cookie).send({ password }).expect(200);
  await request(app).post("/api/settings/account/delete").set("Cookie", actor.cookie).send({ password }).expect(200);
}

/** The actor's `ai_query` rows as stored: details as jsonb and as Postgres text. */
async function storedQueryAudits(userId: string) {
  return db.select({ details: auditLogs.details, text: sql<string>`${auditLogs.details}::text` }).from(auditLogs)
    .where(and(eq(auditLogs.userId, userId), eq(auditLogs.entityType, "ai_query")));
}

describe("Codex B6: a failure after the actor's erasure is persisted content-free (real Postgres)", () => {
  beforeEach(async () => {
    harness = await startR17Harness();
  });

  afterEach(async () => {
    await stopR17Harness(harness);
  });

  it("stores exactly one ai_query row with both erasure flags and no question or diagnostic", async () => {
    const { app, fixture } = harness;
    stubProviders();
    const entered = deferred();
    const release = deferred();
    // Distinct sentinels in the message and in a name the thrower chose.
    const thrown = Object.assign(new Error("Synthetic diagnostic contains SYNTHETIC_ERROR_MESSAGE"), { name: "SYNTHETIC_THROWER_NAME" });
    vi.spyOn(ProviderOrchestrator.prototype, "run").mockImplementation(async () => {
      entered.resolve();
      await release.promise;
      throw thrown;
    });
    const pending = chat(app, fixture.member, { message: QUESTION, clientRequestKey: newKey() }).then((response) => response);
    await within(entered.promise, "the provider stage");

    await erase(app, fixture.member);
    release.resolve();
    const response = await pending;

    expect(response.status).toBe(500);
    expect(JSON.stringify(response.body)).not.toMatch(SENTINELS);
    const rows = await storedQueryAudits(fixture.member.id);
    expect(rows).toHaveLength(1);
    expect(rows[0].details).toMatchObject({ success: false, actor_removed: true, content_erased: true });
    expect(rows[0].details).not.toHaveProperty("query");
    expect(rows[0].details).not.toHaveProperty("error");
    expect(rows[0].text).not.toMatch(SENTINELS);
  });
});
