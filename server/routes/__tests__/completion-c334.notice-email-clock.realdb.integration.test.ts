import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { Client } from "pg";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { users } from "@shared/schema";
import { getTestApp } from "../../__tests__/fixtures";
import { hashPassword } from "../../auth";
import { outboxEventService } from "../../core/events/outbox";
import { db, pool } from "../../db";
import { dispatchSecurityNotice } from "../../services/security-notice-dispatch";
import { parseConnection, resolveTestDatabaseUrl, verifyDatabaseTarget } from "../../testing/test-target.mjs";

const delivery = vi.hoisted(() => ({
  challenges: new Map<string, string>(),
  notices: [] as { to: string; subject: string }[],
}));
vi.mock("../../services/emailService", async (original) => ({
  ...await original<typeof import("../../services/emailService")>(),
  isEmailServiceConfigured: () => true,
  sendVerificationEmail: async (email: string, token: string, isEmailChange = false) => {
    if (isEmailChange) delivery.challenges.set(email, token);
    return true;
  },
  sendEmail: async ({ to, subject }: { to: string; subject: string }) => {
    delivery.notices.push({ to, subject });
    return true;
  },
}));

const requestedZone = process.env.PFA_C334_NOTICE_TEST_ZONE;
const requestedDefault = process.env.PFA_C334_NOTICE_DB_ZONE;
const offsetsByZone = new Map([
  ["UTC", [0, 0]],
  ["Africa/Lusaka", [-120, -120]],
  ["America/Los_Angeles", [480, 420]],
]);
const password = "SyntheticNotice123!", changed = "SyntheticNoticeChanged456!";
const actorIds = new Set<string>();
const minuteMs = 60_000;
const verificationLifetimeMs = 24 * 60 * minuteMs;
const clockSkewMs = 1000;
let app: Awaited<ReturnType<typeof getTestApp>>;
let passwordHash: string;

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

  const plain = new Client(parseConnection(resolveTestDatabaseUrl(process.env)));
  await plain.connect();
  try {
    const sql = "SELECT setting, source FROM pg_catalog.pg_settings WHERE name = 'TimeZone'";
    const inherited = (await plain.query(sql)).rows;
    const application = (await pool.query(sql)).rows;
    expect(inherited).toEqual([{ setting: requestedDefault, source: "database" }]);
    expect(application).toEqual([expect.objectContaining({ setting: "UTC" })]);
    console.info(JSON.stringify({ c334NoticeTokenClocks: { nodeZone, offsets, inherited, application } }));
  } finally {
    await plain.end();
  }
}

async function databaseNowMs() {
  const { rows } = await pool.query<{ now_ms: string }>(
    "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint::text AS now_ms",
  );
  return Number(rows[0].now_ms);
}

function expectBetween(value: number, before: number, after: number) {
  expect(value).toBeGreaterThanOrEqual(before);
  expect(value).toBeLessThanOrEqual(after);
}

async function bracket<T>(operation: () => PromiseLike<T>) {
  const processBefore = Date.now();
  const dbBefore = await databaseNowMs();
  const result = await operation();
  const dbAfter = await databaseNowMs();
  const processAfter = Date.now();
  expect(dbAfter).toBeGreaterThanOrEqual(dbBefore);
  expectBetween(dbBefore, processBefore - clockSkewMs, processAfter + clockSkewMs);
  expectBetween(dbAfter, processBefore - clockSkewMs, processAfter + clockSkewMs);
  return { result, dbBefore, dbAfter, processBefore, processAfter };
}

function expectProcessInstant(value: number, time: Awaited<ReturnType<typeof bracket>>) {
  expectBetween(value, time.processBefore, time.processAfter);
  expectBetween(value, time.dbBefore - clockSkewMs, time.dbAfter + clockSkewMs);
}

const fixtureStageErrors = {
  insertActor: "Synthetic actor insert failed",
  dispatchHeld: "Quiet-hours notice dispatch failed",
  dispatchReady: "Eligible notice dispatch failed",
  readDeadline: "Email deadline readback failed",
} as const;

async function atFixtureStage<T>(stage: keyof typeof fixtureStageErrors, operation: () => PromiseLike<T>): Promise<T> {
  try {
    return await operation();
  } catch {
    // Database errors and their causes can render bound credentials in the reporter.
    throw new Error(fixtureStageErrors[stage]);
  }
}

async function loginActor() {
  const id = randomUUID(), email = `c334-mail-${id}@example.invalid`;
  actorIds.add(id);
  await atFixtureStage("insertActor", () => db.insert(users).values({
    id, email, username: `c334-${id}`, passwordHash, emailVerified: true, timezone: "Africa/Lusaka",
  }));
  await pool.query(`
    INSERT INTO user_notification_preferences (user_id, notification_type, in_app_enabled, email_enabled, push_enabled)
    VALUES ($1, 'new_login', false, false, false)
  `, [id]);
  const response = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  expect(response.body.data.user).toMatchObject({ id, emailVerified: true });
  const headers = response.headers["set-cookie"] as unknown as string[];
  const cookie = headers.find(value => value.startsWith("connect.sid="))?.split(";")[0];
  if (!cookie) throw new Error("The signed login cookie was not issued");
  return { id, email, cookie };
}
type Actor = Awaited<ReturnType<typeof loginActor>>;

function lusakaWallHm(instantMs: number) {
  // Lusaka is UTC+02:00. The fixture's independent oracle uses arithmetic.
  return new Date(instantMs + 2 * 60 * minuteMs).toISOString().slice(11, 16);
}

async function readNotice(userId: string) {
  const { rows } = await pool.query<{
    id: string; status: string; last_error: string | null; retry_count: number; dispatch_generation: number;
    occurred_at: string; created_ms: string; audit_ms: string; release_ms: string | null;
    started_ms: string | null; processed_ms: string | null; future: boolean | null;
  }>(`
    SELECT o.id, o.status, o.last_error, o.retry_count, o.dispatch_generation, o.payload->>'occurredAt' AS occurred_at,
           floor(extract(epoch FROM (o.created_at AT TIME ZONE 'UTC')) * 1000)::bigint::text AS created_ms,
           floor(extract(epoch FROM (a.created_at AT TIME ZONE 'UTC')) * 1000)::bigint::text AS audit_ms,
           floor(extract(epoch FROM (o.next_retry_at AT TIME ZONE 'UTC')) * 1000)::bigint::text AS release_ms,
           floor(extract(epoch FROM (o.dispatch_started_at AT TIME ZONE 'UTC')) * 1000)::bigint::text AS started_ms,
           floor(extract(epoch FROM (o.processed_at AT TIME ZONE 'UTC')) * 1000)::bigint::text AS processed_ms,
           o.next_retry_at > clock_timestamp() AS future
    FROM outbox_events o JOIN security_audit_logs a ON a.id = o.aggregate_id
    WHERE o.event_type = 'security.notice.requested' AND o.aggregate_type = 'security_audit'
      AND o.payload->>'userId' = a.user_id::text AND o.payload->>'kind' = 'password_changed'
      AND a.user_id = $1 AND a.event_type = 'PASSWORD_CHANGE'
  `, [userId]);
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function issuePasswordNotice(actor: Actor) {
  await pool.query(`
    INSERT INTO user_notification_preferences (user_id, notification_type, in_app_enabled, email_enabled)
    VALUES ($1, 'password_changed', true, true)
  `, [actor.id]);
  await request(app).post("/api/settings/security/step-up").set("Cookie", actor.cookie).send({ password }).expect(200);
  const time = await bracket(() => request(app).put("/api/settings/security/password").set("Cookie", actor.cookie)
    .send({ currentPassword: password, newPassword: changed, confirmPassword: changed }).expect(200));
  const pending = await readNotice(actor.id);
  expect(pending).toMatchObject({ status: "pending", release_ms: null, started_ms: null, processed_ms: null, retry_count: 0 });
  const occurredMs = Date.parse(pending.occurred_at);
  expectProcessInstant(occurredMs, time);
  expect(Number(pending.audit_ms)).toBe(occurredMs);
  expectBetween(Number(pending.created_ms), time.dbBefore, time.dbAfter);
  return pending;
}

describe.skipIf(requestedZone === undefined && requestedDefault === undefined)("C3-34 persisted notice and email-token clocks", () => {
  beforeAll(async () => {
    await assertClockSetup();
    passwordHash = await hashPassword(password);
    app = await getTestApp();
  }, 30_000);

  afterAll(async () => {
    delivery.challenges.clear();
    for (const id of actorIds) {
      await pool.query("DELETE FROM outbox_events WHERE payload->>'userId' = $1", [id]);
      await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1 OR target_user_id = $1", [id]);
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1 OR sess->>\'mfaPendingUserId\' = $1', [id]);
      await pool.query("DELETE FROM audit_logs WHERE user_id = $1", [id]);
      await pool.query("DELETE FROM users WHERE id = $1", [id]);
    }
  }, 30_000);

  it("compares a signed notice deferral and eligible delivery to the persisted database clock", async () => {
    const held = await loginActor(), ready = await loginActor();
    const anchorMs = Math.floor(await databaseNowMs() / minuteMs) * minuteMs;
    const quietStartMs = anchorMs - 20 * minuteMs, releaseMs = anchorMs + 20 * minuteMs;
    await pool.query(`
      INSERT INTO user_quiet_hours (user_id, enabled, start_time, end_time, timezone)
      VALUES ($1, true, $2, $3, 'Africa/Lusaka')
    `, [held.id, lusakaWallHm(quietStartMs), lusakaWallHm(releaseMs)]);

    const heldEvent = await issuePasswordNotice(held), readyEvent = await issuePasswordNotice(ready);
    const dueIds = async () => (await outboxEventService.getPendingEvents(1000)).map(event => event.id);
    expect(await dueIds()).toEqual(expect.arrayContaining([heldEvent.id, readyEvent.id]));
    // The real selector is unmodified. Dispatch the selected fixture IDs only.
    const beforeDispatch = delivery.notices.length;
    const deferred = await bracket(() => atFixtureStage("dispatchHeld", () => dispatchSecurityNotice(heldEvent.id)));
    expect(deferred.result).toBe(false);
    expect(delivery.notices).toHaveLength(beforeDispatch);
    expect(deferred.dbBefore).toBeGreaterThan(quietStartMs);
    expect(deferred.dbAfter).toBeLessThan(releaseMs);
    const persisted = await readNotice(held.id);
    expect(persisted).toMatchObject({ id: heldEvent.id, status: "pending", retry_count: 0, dispatch_generation: 0,
      last_error: "quiet_hours_deferred", started_ms: null, processed_ms: null, future: true });
    expect(Number(persisted.release_ms)).toBe(releaseMs);
    const afterDeferral = await dueIds();
    expect(afterDeferral.includes(heldEvent.id)).toBe(false);
    expect(afterDeferral.includes(readyEvent.id)).toBe(true);

    const sent = await bracket(() => atFixtureStage("dispatchReady", () => dispatchSecurityNotice(readyEvent.id)));
    expect(sent.result).toBe(true);
    expect(delivery.notices.slice(beforeDispatch)).toEqual([{ to: ready.email, subject: "Password changed" }]);
    const completed = await readNotice(ready.id);
    expect(completed).toMatchObject({
      id: readyEvent.id, status: "completed", retry_count: 0, dispatch_generation: 1, release_ms: null, last_error: null,
    });
    expectBetween(Number(completed.started_ms), sent.dbBefore, sent.dbAfter);
    expectProcessInstant(Number(completed.processed_ms), sent);
    expect((await dueIds()).includes(readyEvent.id)).toBe(false);
    console.info(JSON.stringify({ c334NoticeTiming: {
      quietStartMs, persistedReleaseMs: Number(persisted.release_ms), checkedAtMs: deferred.dbAfter,
      dispatchStartMs: Number(completed.started_ms), dispatchCompletionMs: Number(completed.processed_ms),
    } }));
  });

  it("reads a normally issued email change deadline on the same clock and consumes the actual token", async () => {
    const actor = await loginActor(), next = `c334-next-${actor.id}@example.invalid`;
    const issue = await bracket(() => request(app).post("/api/settings/security/email/change").set("Cookie", actor.cookie)
      .send({ newEmail: next, password }).expect(200));
    expect(issue.result.body.data.delivery).toBe("accepted");
    const token = delivery.challenges.get(next);
    delivery.challenges.delete(next);
    // Fail without emitting the token, digest, or response body.
    if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error("The stub did not capture a valid email change challenge");
    const digest = createHash("sha256").update(token).digest("hex");
    const { rows: [persisted] } = await atFixtureStage("readDeadline", () => pool.query<{
      unchanged_identity: boolean; bound: boolean; live: boolean; expiry_ms: string;
    }>(`
      SELECT email = $2 AND email_verified AS unchanged_identity,
             pending_email = $3 AND email_verification_token = $4 AS bound,
             email_verification_expiry > clock_timestamp() AS live,
             floor(extract(epoch FROM (email_verification_expiry AT TIME ZONE 'UTC')) * 1000)::bigint::text AS expiry_ms
      FROM users WHERE id = $1
    `, [actor.id, actor.email, next, digest]));
    expect(persisted).toMatchObject({ unchanged_identity: true, bound: true, live: true });
    const expiryMs = Number(persisted.expiry_ms), issuanceMs = expiryMs - verificationLifetimeMs;
    expectProcessInstant(issuanceMs, issue);
    const [loaded] = await db.select({ expiry: users.emailVerificationExpiry }).from(users).where(eq(users.id, actor.id));
    expect(loaded.expiry?.getTime()).toBe(expiryMs);

    const consume = await bracket(() => request(app).post("/api/settings/security/email/verify").set("Cookie", actor.cookie)
      .send({ token }).expect(200));
    expect(consume.result.body.success).toBe(true);
    expect(consume.dbAfter).toBeLessThan(expiryMs);
    const { rows } = await pool.query<{ changed_and_cleared: boolean; consumed_ms: string }>(`
      SELECT u.email = $2 AND u.email_verified AND u.pending_email IS NULL AND u.email_verification_token IS NULL
             AND u.email_verification_expiry IS NULL AS changed_and_cleared,
             floor(extract(epoch FROM (a.created_at AT TIME ZONE 'UTC')) * 1000)::bigint::text AS consumed_ms
      FROM users u JOIN security_audit_logs a ON a.user_id = u.id AND a.event_type = 'EMAIL_CHANGED'
      WHERE u.id = $1
    `, [actor.id, next]);
    expect(rows).toEqual([expect.objectContaining({ changed_and_cleared: true })]);
    const consumedMs = Number(rows[0].consumed_ms);
    expectProcessInstant(consumedMs, consume);
    expectBetween(consumedMs, issuanceMs, expiryMs);
    console.info(JSON.stringify({ c334EmailTiming: { issuanceMs, expiryMs, consumedMs } }));
  });
});
