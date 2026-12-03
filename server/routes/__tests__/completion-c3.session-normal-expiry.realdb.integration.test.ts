import { randomUUID } from "node:crypto";
import type { SessionData } from "express-session";
import { Client } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { hashPassword } from "../../auth";
import { sessionStore } from "../../config/session-store";
import { db, pool } from "../../db";
import { parseConnection, resolveTestDatabaseUrl, verifyDatabaseTarget } from "../../testing/test-target.mjs";

// Opt in only on an exclusive marked target. TZ is set before the worker
// starts, and the database default is configured and preserved by the operator.
const requestedZone = process.env.PFA_C334_SESSION_TEST_ZONE;
const requestedDefault = process.env.PFA_C334_SESSION_DB_ZONE;
const offsetsByZone = new Map([
  ["UTC", [0, 0]],
  ["Africa/Lusaka", [-120, -120]],
  ["America/Los_Angeles", [480, 420]],
]);
const password = "SyntheticC3SessionExpiry123!";
const actorIds = new Set<string>();
const ownedSids = new Set<string>();
const gets: { sid: string; userId: string | undefined; failed: boolean }[] = [];
let app: Awaited<ReturnType<typeof getTestApp>>;
let passwordHash: string;
type Writer = (sid: string, data: SessionData, callback?: (error?: unknown) => void) => void;
type Write = {
  kind: "set" | "touch";
  sid: string;
  userId: string | undefined;
  nativeExpiryMs: number | null;
  completed: Promise<unknown>;
};
const writes: Write[] = [];

// Observe untouched arguments and completion from the real Express writers.
function observe(kind: Write["kind"], original: Writer): Writer {
  return (sid, data, callback) => {
    let finish!: (error?: unknown) => void;
    const completed = new Promise<unknown>(resolve => { finish = resolve; });
    writes.push({ kind, sid, userId: data.userId,
      nativeExpiryMs: data.cookie.expires instanceof Date ? data.cookie.expires.getTime() : null, completed });
    try {
      original(sid, data, error => { finish(error); callback?.(error); });
    } catch (error) {
      finish(error);
      throw error;
    }
  };
}

async function completed(entries: Write[]) {
  for (const failure of await Promise.all(entries.map(entry => entry.completed))) if (failure) throw failure;
}

async function assertClockSetup() {
  const expectedOffsets = offsetsByZone.get(requestedZone ?? "");
  expect(expectedOffsets, "supported explicit worker zone").toBeDefined();
  expect(process.env.TZ).toBe(requestedZone);
  const nodeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const offsets = [0, 6].map(month => new Date(Date.UTC(2026, month, 15, 12)).getTimezoneOffset());
  expect(nodeZone).toBe(requestedZone);
  expect(offsets).toEqual(expectedOffsets);
  expect(["UTC", "Africa/Lusaka"]).toContain(requestedDefault);
  expect(process.env.PFA_TEST_MODE).toBe("database");
  await verifyDatabaseTarget();

  // This guarded client supplies no startup timezone option. Its setting
  // source proves the configured database default was actually inherited.
  const plain = new Client(parseConnection(resolveTestDatabaseUrl(process.env)));
  await plain.connect();
  try {
    const settingsSql = "SELECT setting, source FROM pg_catalog.pg_settings WHERE name = 'TimeZone'";
    const inherited = (await plain.query(settingsSql)).rows;
    const application = (await pool.query(settingsSql)).rows;
    expect(inherited).toEqual([{ setting: requestedDefault, source: "database" }]);
    expect(application).toEqual([expect.objectContaining({ setting: "UTC" })]);
    console.info(JSON.stringify({ c334SessionClocks: { nodeZone, offsets, inherited, application } }));
  } finally {
    await plain.end();
  }
  const { rows } = await pool.query('SELECT count(*)::int AS count FROM "session"');
  expect(rows, "fresh, exclusive session table").toEqual([{ count: 0 }]);
}

async function loginActor() {
  const id = randomUUID(), email = `c3-session-expiry-${id}@example.invalid`;
  actorIds.add(id);
  await db.insert(users).values({ id, username: `c3sess-${id}`, email, passwordHash, emailVerified: true });

  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  expect(login.body.data.user).toMatchObject({ id, emailVerified: true });
  const cookies = login.headers["set-cookie"] as unknown as string[];
  const cookie = cookies.find(value => value.startsWith("connect.sid="))!.split(";")[0];
  const decoded = decodeURIComponent(cookie);
  expect(decoded).toMatch(/^connect\.sid=s:/);
  const sid = decoded.slice("connect.sid=s:".length).split(".")[0];
  expect(sid.length).toBeGreaterThan(0);
  ownedSids.add(sid);
  const issued = writes.filter(write => write.kind === "set" && write.sid === sid);
  expect(issued).toHaveLength(1);
  expect(issued[0].userId).toBe(id);
  await completed(issued);
  return { id, cookie, sid, issued: issued[0] };
}
type Actor = Awaited<ReturnType<typeof loginActor>>;

async function sessionRow(sid: string) {
  const { rows } = await pool.query<{
    expire_text: string; consumer_ms: string; database_zone: string; payload_digest: string; db_live: boolean;
  }>(`
    SELECT expire::text AS expire_text,
      (extract(epoch FROM (expire AT TIME ZONE current_setting('TimeZone'))) * 1000)::text AS consumer_ms,
      current_setting('TimeZone') AS database_zone, md5(sess::text) AS payload_digest,
      expire >= now() AS db_live
    FROM "session" WHERE sid = $1
  `, [sid]);
  expect(rows.length).toBeLessThanOrEqual(1);
  return rows[0];
}

async function assertStoredInstant(write: Write) {
  await completed([write]);
  expect(write.nativeExpiryMs).not.toBeNull();
  expect(Number.isFinite(write.nativeExpiryMs)).toBe(true);
  const row = await sessionRow(write.sid);
  expect(row).toBeDefined();
  expect(row.expire_text).toMatch(/^\d{4}-\d{2}-\d{2} /);
  const observation = { writer: write.kind, nodeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    databaseZone: row.database_zone, nativeExpiryMs: write.nativeExpiryMs,
    storedExpire: row.expire_text, consumerExpiryMs: Number(row.consumer_ms) };
  console.info(JSON.stringify({ sessionNormalExpiry: observation }));
  expect(row.database_zone).toBe("UTC");
  expect(observation.consumerExpiryMs).toBe(write.nativeExpiryMs);
  expect(row.db_live).toBe(true);
  return row;
}

async function readIdentity(actor: Actor, status: 200 | 401) {
  const offset = gets.length;
  const response = await request(app).get("/api/auth/me").set("Cookie", actor.cookie).expect(status);
  expect(gets.slice(offset).filter(get => get.sid === actor.sid)).toEqual([{
    sid: actor.sid, userId: status === 200 ? actor.id : undefined, failed: false,
  }]);
  if (status === 200) expect(response.body.data.user).toMatchObject({ id: actor.id, emailVerified: true });
}

async function readAndAssertTouch(actor: Actor) {
  const offset = writes.length;
  await readIdentity(actor, 200);
  const observed = writes.slice(offset).filter(write => write.sid === actor.sid);
  expect(observed.map(write => write.kind)).toEqual(["touch"]);
  expect(observed[0].userId).toBe(actor.id);
  return assertStoredInstant(observed[0]);
}

async function setFixtureDeadline(actor: Actor, expiryMs: number) {
  // Only the fixture clock boundary is artificial. The signed row and payload
  // were created via login. An ISO string supplies a known UTC test deadline.
  const result = await pool.query(`
    UPDATE "session" SET expire = $3::timestamptz AT TIME ZONE 'UTC'
    WHERE sid = $1 AND sess->>'userId' = $2
  `, [actor.sid, actor.id, new Date(expiryMs).toISOString()]);
  expect(result.rowCount).toBe(1);
}

async function assertPruneOwnsTargetRows() {
  // The inherited production pruner works across the session table.
  const { rows } = await pool.query(`
    SELECT NOT EXISTS (SELECT 1 FROM "session" WHERE NOT (sid = ANY($1::text[]))) AS owned
  `, [[...ownedSids]]);
  expect(rows).toEqual([{ owned: true }]);
}

function prune() {
  return new Promise<void>((resolve, reject) => sessionStore.pruneSessions(error => error ? reject(error) : resolve()));
}

function get(sid: string) {
  return new Promise<SessionData | null | undefined>((resolve, reject) => {
    sessionStore.get(sid, (error, data) => error ? reject(error) : resolve(data));
  });
}

function startAtLibraryTime<T>(nowMs: number, start: () => T): T {
  // connect-pg-simple samples Date.now() while starting get/prune, before
  // async PostgreSQL work. Restore immediately; no signed request uses this.
  const clock = vi.spyOn(Date, "now").mockReturnValue(nowMs);
  try {
    return start();
  } finally {
    clock.mockRestore();
  }
}

describe.skipIf(requestedZone === undefined && requestedDefault === undefined)("C3-34 normal session clocks", () => {
  beforeAll(async () => {
    await assertClockSetup();
    passwordHash = await hashPassword(password);
    app = await getTestApp();
    const originalSet = sessionStore.set.bind(sessionStore), originalTouch = sessionStore.touch.bind(sessionStore);
    const originalGet = sessionStore.get.bind(sessionStore);
    vi.spyOn(sessionStore, "set").mockImplementation(observe("set", originalSet));
    vi.spyOn(sessionStore, "touch").mockImplementation(observe("touch", originalTouch));
    vi.spyOn(sessionStore, "get").mockImplementation((sid, callback) => {
      originalGet(sid, (error, data) => {
        gets.push({ sid, userId: data?.userId, failed: Boolean(error) });
        callback(error, data);
      });
    });
  }, 30_000);

  afterAll(async () => {
    try {
      await completed(writes);
    } finally {
      vi.restoreAllMocks();
      for (const id of actorIds) {
        await pool.query("DELETE FROM outbox_events WHERE payload->>'userId' = $1", [id]);
        await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1 OR target_user_id = $1", [id]);
        await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1 OR sess->>\'mfaPendingUserId\' = $1', [id]);
        await pool.query("DELETE FROM audit_logs WHERE user_id = $1", [id]);
        await pool.query("DELETE FROM users WHERE id = $1", [id]);
      }
    }
  }, 30_000);

  it("persists the real login set and signed identity get/touch on one clock", async () => {
    const actor = await loginActor();
    const issued = await assertStoredInstant(actor.issued);
    const touched = await readAndAssertTouch(actor);
    expect(touched.payload_digest).toBe(issued.payload_digest);
  });

  it("rejects an expired real signed session and prunes it with the real clock", async () => {
    const expired = await loginActor(), control = await loginActor();
    const shortenedMs = Date.now() + 300_000;
    await setFixtureDeadline(expired, shortenedMs);
    const shortened = await sessionRow(expired.sid);
    expect(Number(shortened.consumer_ms)).toBe(shortenedMs);
    expect(shortened.db_live).toBe(true);
    const renewed = await readAndAssertTouch(expired);
    expect(Number(renewed.consumer_ms)).toBeGreaterThan(shortenedMs);
    expect(renewed.payload_digest).toBe(shortened.payload_digest);
    const liveControl = await assertStoredInstant(control.issued);
    const expiryMs = Date.now() - 60_000;
    await setFixtureDeadline(expired, expiryMs);
    const expiredRow = await sessionRow(expired.sid);
    expect(Number(expiredRow.consumer_ms)).toBe(expiryMs);
    expect(expiredRow.db_live).toBe(false);

    const offset = writes.length;
    await readIdentity(expired, 401);
    expect(writes.slice(offset).filter(write => write.sid === expired.sid)).toEqual([]);
    expect(await sessionRow(expired.sid)).toEqual(expiredRow);

    await assertPruneOwnsTargetRows();
    await prune();
    expect(await sessionRow(expired.sid)).toBeUndefined();
    expect(await sessionRow(control.sid)).toEqual(liveControl);
    await readIdentity(control, 200);
    await completed(writes.filter(write => write.sid === control.sid));
  });

  it("characterizes the inherited ceil-second get/prune edge with real rows and a controlled library clock", async () => {
    const insideSecond = await loginActor(), atCutoff = await loginActor();
    const baseMs = Math.ceil(Date.now() / 1000) * 1000 + 60_000;
    const libraryNowMs = baseMs + 250, insideExpiryMs = baseMs + 750, cutoffMs = baseMs + 1000;
    await setFixtureDeadline(insideSecond, insideExpiryMs);
    await setFixtureDeadline(atCutoff, cutoffMs);
    const insideRow = await sessionRow(insideSecond.sid);
    const cutoffRow = await sessionRow(atCutoff.sid);
    expect(Number(insideRow.consumer_ms)).toBe(insideExpiryMs);
    expect(Number(cutoffRow.consumer_ms)).toBe(cutoffMs);
    expect([insideRow.db_live, cutoffRow.db_live]).toEqual([true, true]);

    // At the fixed fractional instant both rows are in the future, but only
    // the equality control reaches a live guarded payload after the base get.
    expect(await startAtLibraryTime(libraryNowMs, () => get(insideSecond.sid))).toBeUndefined();
    expect(await startAtLibraryTime(libraryNowMs, () => get(atCutoff.sid))).toMatchObject({ userId: atCutoff.id });
    expect(await sessionRow(insideSecond.sid)).toEqual(insideRow);
    await assertPruneOwnsTargetRows();
    await startAtLibraryTime(libraryNowMs, prune);
    expect(await sessionRow(insideSecond.sid)).toBeUndefined();
    expect(await sessionRow(atCutoff.sid)).toEqual(cutoffRow);
    console.info(JSON.stringify({ c334SessionRounding: { libraryNowMs, insideExpiryMs, cutoffMs } }));
  });
});
