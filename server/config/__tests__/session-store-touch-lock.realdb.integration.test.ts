/**
 * 40P01 in GuardedSessionStore.persist (PR #81 e2e, 2026-11-29): every
 * authenticated response ends with a session touch. The touch locked the
 * user's `users` row FOR UPDATE and only then updated its "session" row. A
 * transaction that takes the same two rows the other way round (the e2e
 * fixture cleanup deletes the user's "session" rows, then the user) deadlocks
 * with it: the touch waits on the session row, the other waits on the user.
 *
 * The holder below plays that other transaction. It locks the session row,
 * starts a touch, waits until the touch's UPDATE queues behind it, and then
 * takes the user row with NOWAIT. A refusal (55P03) proves the touch held the
 * user row while it waited, which is the half of the cycle the store owns.
 * NOWAIT keeps the case off the deadlock detector: nothing waits on the touch.
 *
 * The other cases pin what the touch must still refuse: a session of an older
 * security generation, and a revoked session, keep their expiry.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import type { SessionData } from "express-session";
import { eq } from "drizzle-orm";
import { db, pool } from "../../db";
import { sessionRevocations, users } from "@shared/schema";
import { GuardedSessionStore } from "../session-store";
import { sessionIdentityHash } from "../../services/session-identity";
import { connectWithin } from "../../testing/tag-write-order";

const LOCK_NOT_AVAILABLE = "55P03";
const WAIT_MS = 5_000;
const POLL_MS = 25;
const DAY_MS = 24 * 60 * 60 * 1000;
const COOKIE_MAX_AGE_MS = 30 * DAY_MS;
// The holder's own statements are never blocked by itself, so only the touch matches.
const TOUCH_UPDATE = /^\s*update\s+"session"/i;

const store = new GuardedSessionStore({ pool, tableName: "session", createTableIfMissing: false });
const userId = randomUUID();

function sessionData(generation: number): SessionData {
  const cookie = { originalMaxAge: COOKIE_MAX_AGE_MS, maxAge: COOKIE_MAX_AGE_MS, httpOnly: true, path: "/",
    expires: new Date(Date.now() + COOKIE_MAX_AGE_MS) };
  return { cookie, userId, securityGeneration: generation } as unknown as SessionData;
}

function touch(sid: string, data: SessionData): Promise<void> {
  return new Promise((resolve, reject) => store.touch(sid, data, (error) => (error ? reject(error) : resolve())));
}

/** A persisted session for the fixture user whose expiry is one hour away. */
async function seedSession(generation: number): Promise<string> {
  const sid = `touch-lock-${randomUUID()}`;
  await pool.query('INSERT INTO "session" (sid, sess, expire) VALUES ($1, $2, now() + interval \'1 hour\')',
    [sid, JSON.stringify(sessionData(generation))]);
  return sid;
}

async function expiresWithinADay(sid: string): Promise<boolean> {
  const { rows } = await pool.query<{ soon: boolean }>(
    'SELECT expire < now() + interval \'1 day\' AS soon FROM "session" WHERE sid = $1', [sid]);
  return rows[0].soon;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const { code } = error as { code: unknown };
  return typeof code === "string" ? code : undefined;
}

describe("GuardedSessionStore touch lock order (40P01)", () => {
  beforeAll(async () => {
    await db.insert(users).values({
      id: userId, email: `touch-lock-${userId}@example.test`, username: `touch-lock-${userId}`,
      passwordHash: "synthetic-not-a-real-hash", emailVerified: true,
    });
  });

  afterAll(async () => {
    await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [userId]);
    await db.delete(users).where(eq(users.id, userId));
  });

  it("does not hold the user row while it waits on the session row", async () => {
    const sid = await seedSession(0);
    const holder = await connectWithin(pool);
    let pending: Promise<void> | undefined;
    let settled = false;
    let touchWaited = false;
    let touchHeldUser = false;
    try {
      await holder.query("BEGIN");
      await holder.query("SET LOCAL lock_timeout = '5s'");
      await holder.query("SELECT sid FROM session WHERE sid = $1 FOR UPDATE", [sid]);
      pending = touch(sid, sessionData(0));
      void pending.then(() => { settled = true; }, () => { settled = true; });

      const deadline = Date.now() + WAIT_MS;
      while (!touchWaited && !settled && Date.now() < deadline) {
        await holder.query("SELECT pg_stat_clear_snapshot()");
        const { rows } = await holder.query<{ query: string }>(`SELECT query FROM pg_stat_activity
          WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid)) AND wait_event_type = 'Lock'`);
        touchWaited = rows.some((row) => TOUCH_UPDATE.test(row.query));
        if (!touchWaited) await new Promise((resolve) => setTimeout(resolve, POLL_MS));
      }

      try {
        await holder.query("SELECT id FROM users WHERE id = $1 FOR UPDATE NOWAIT", [userId]);
      } catch (error) {
        if (errorCode(error) !== LOCK_NOT_AVAILABLE) throw error;
        touchHeldUser = true;
      }
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      if (pending) await Promise.allSettled([pending]);
    }

    expect(touchWaited, "the touch's UPDATE queued behind the held session row").toBe(true);
    expect(touchHeldUser, "the touch held users FOR UPDATE while it waited (deadlock half)").toBe(false);
    await expect(pending).resolves.toBeUndefined();
    expect(await expiresWithinADay(sid), "the touch extended the live session").toBe(false);
  });

  it("does not extend a session of an older security generation", async () => {
    const sid = await seedSession(0);
    await db.update(users).set({ securityGeneration: 1 }).where(eq(users.id, userId));
    try {
      await touch(sid, sessionData(0));
      expect(await expiresWithinADay(sid)).toBe(true);
    } finally {
      await db.update(users).set({ securityGeneration: 0 }).where(eq(users.id, userId));
    }
  });

  it("does not extend a revoked session", async () => {
    const sid = await seedSession(0);
    await db.insert(sessionRevocations).values({ userId, sessionIdHash: sessionIdentityHash(sid) });
    await touch(sid, sessionData(0));
    expect(await expiresWithinADay(sid)).toBe(true);
  });
});
