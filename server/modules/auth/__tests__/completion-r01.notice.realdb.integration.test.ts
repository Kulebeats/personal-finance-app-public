import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import pg from "pg";
import { randomBytes, randomUUID, createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { and, eq, sql } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, outboxEvents, securityAuditLogs, userNotificationPreferences, userQuietHours, users } from "@shared/schema";
import * as auth from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { outboxEventService } from "../../../core/events/outbox";
import { processEvents } from "../../../core/events/processor";
import * as mail from "../../../services/emailService";
import { dispatchSecurityNotice } from "../../../services/security-notice-dispatch";

vi.mock("../../../services/emailService", async (original) => ({
  ...await original<typeof import("../../../services/emailService")>(),
  isEmailServiceConfigured: vi.fn(() => false),
  sendEmail: vi.fn(async () => true),
}));

const password = "SyntheticNotice123!", changed = "SyntheticNoticeChanged456!";
const ids: string[] = [];
let app: Awaited<ReturnType<typeof getTestApp>>;
async function fixture() {
  const id = randomUUID(), email = `r01-notice-${id}@example.invalid`;
  const hash = await auth.hashPassword(password);
  await db.insert(users).values({ id, email, username: `notice-${id}`, passwordHash: hash, emailVerified: true, timezone: "Africa/Lusaka" });
  ids.push(id);
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  const cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  await request(app).post("/api/settings/security/step-up").set("Cookie", cookie).send({ password }).expect(200);
  return { id, email, hash, cookie };
}
function change(user: Awaited<ReturnType<typeof fixture>>) {
  return request(app).put("/api/settings/security/password").set("Cookie", user.cookie)
    .send({ currentPassword: password, newPassword: changed, confirmPassword: changed });
}
async function token(userId: string) {
  const raw = randomBytes(32).toString("hex");
  await pool.query("INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')", [userId, createHash("sha256").update(raw).digest("hex")]);
  return raw;
}

describe("R01 atomic sanitized security notices", () => {
  beforeAll(async () => { app = await getTestApp(); });
  afterAll(async () => {
    vi.restoreAllMocks();
    for (const id of ids) {
      await pool.query("DELETE FROM outbox_events WHERE payload->>'userId' = $1", [id]);
      await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1", [id]);
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [id]);
      await db.delete(users).where(eq(users.id, id));
    }
  });
  it.each(["change", "reset"] as const)("%s commits its security audit, notice and credential as one unit", async (kind) => {
    const user = await fixture();
    if (kind === "change") await change(user).expect(200);
    else await request(app).post("/api/auth/reset-password").send({ token: await token(user.id), newPassword: changed }).expect(200);
    const { rows: audits } = await pool.query("SELECT id, event_type, details FROM security_audit_logs WHERE user_id = $1 AND event_type = $2", [user.id, kind === "change" ? "PASSWORD_CHANGE" : "PASSWORD_RESET_COMPLETE"]);
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toEqual({ action: kind === "change" ? "password_change" : "password_reset", sessionsRevoked: true });
    const { rows } = await pool.query("SELECT aggregate_id, payload, status, last_error FROM outbox_events WHERE payload->>'userId' = $1 AND event_type = 'security.notice.requested'", [user.id]);
    expect(rows).toHaveLength(1);
    expect(rows[0].aggregate_id).toBe(audits[0].id);
    expect(rows[0]).toMatchObject({ status: "suppressed", last_error: "email_preference_disabled" });
    expect(Object.keys(rows[0].payload).sort()).toEqual(["channel", "kind", "occurredAt", "recipient", "userId", "version"]);
    expect(rows[0].payload).toMatchObject({ version: 1, userId: user.id, kind: "password_changed", recipient: user.email, channel: "email" });
    const serialized = JSON.stringify({ audits, rows });
    for (const secret of [password, changed, user.hash]) expect(serialized).not.toContain(secret);
    expect((await pool.query("SELECT type, dedupe_key FROM notifications WHERE user_id = $1 AND type = 'password_changed'", [user.id])).rows)
      .toEqual([{ type: "password_changed", dedupe_key: `security:${audits[0].id}:in_app` }]);
  });
  it.each([ ["change", "outbox_events"], ["reset", "outbox_events"], ["change", "security_audit_logs"], ["reset", "security_audit_logs"] ] as const)("an actual %s/%s insertion failure rolls back credentials, audit and notice", async (kind, table) => {
    const user = await fixture(), raw = await token(user.id);
    const original = pg.Client.prototype.query;
    const spy = vi.spyOn(pg.Client.prototype, "query").mockImplementation(function (this: pg.Client, ...args: any[]) {
      const text = typeof args[0] === "string" ? args[0] : args[0]?.text;
      if (text?.startsWith(`insert into "${table}"`)) {
        return (original as any).apply(this, args).then(() => { throw new Error("Synthetic failure after actual outbox insertion"); });
      }
      return (original as any).apply(this, args);
    } as any);
    try {
      if (kind === "change") await change(user).expect(500);
      else await request(app).post("/api/auth/reset-password").send({ token: raw, newPassword: changed }).expect(500);
    } finally { spy.mockRestore(); }
    expect((await pool.query("SELECT password_hash, security_generation FROM users WHERE id = $1", [user.id])).rows[0]).toEqual({ password_hash: user.hash, security_generation: 0 });
    expect((await pool.query("SELECT id FROM security_audit_logs WHERE user_id = $1 AND event_type IN ('PASSWORD_CHANGE','PASSWORD_RESET_COMPLETE')", [user.id])).rows).toHaveLength(0);
    expect((await pool.query("SELECT id FROM outbox_events WHERE payload->>'userId' = $1", [user.id])).rows).toHaveLength(0);
    expect((await pool.query("SELECT used_at FROM password_reset_tokens WHERE user_id = $1", [user.id])).rows[0].used_at).toBeNull();
    await request(app).get("/api/auth/me").set("Cookie", user.cookie).expect(200);
  });
  it("retains audit and explicit email suppression when both notice channels are opted out", async () => {
    const user = await fixture();
    await pool.query("INSERT INTO user_notification_preferences(user_id,notification_type,in_app_enabled,email_enabled) VALUES ($1,'password_changed',false,false)", [user.id]);
    await change(user).expect(200);
    expect((await pool.query("SELECT id FROM security_audit_logs WHERE user_id = $1 AND event_type = 'PASSWORD_CHANGE'", [user.id])).rows).toHaveLength(1);
    expect((await pool.query("SELECT id FROM notifications WHERE user_id = $1 AND type = 'password_changed'", [user.id])).rows).toHaveLength(0);
    expect((await pool.query("SELECT status, last_error FROM outbox_events WHERE payload->>'userId' = $1", [user.id])).rows)
      .toEqual([{ status: "suppressed", last_error: "email_preference_disabled" }]);
  });
  it("the database rejects duplicate event/recipient/channel identity case-insensitively", async () => {
    const user = await fixture();
    await change(user).expect(200);
    await expect(pool.query(`INSERT INTO outbox_events(event_type,aggregate_type,aggregate_id,payload)
      SELECT event_type,aggregate_type,aggregate_id,jsonb_set(payload,'{recipient}',to_jsonb(upper(payload->>'recipient')))
      FROM outbox_events WHERE payload->>'userId' = $1`, [user.id])).rejects.toMatchObject({ code: "23505" });
    expect((await pool.query("SELECT id FROM outbox_events WHERE payload->>'userId' = $1", [user.id])).rows).toHaveLength(1);
  });

  it.each([
    { window: "saved zone only", windowOffsetHours: 9, defer: true },
    { window: "profile zone only", windowOffsetHours: 2, defer: false },
  ])("uses the signed saved quiet hours for a real password notice ($window)", async ({ windowOffsetHours, defer }) => {
    const user = await fixture();
    const journal = await mkdtemp(join(tmpdir(), "pfa-signed-notice-"));
    const readNotices = () => db.select().from(outboxEvents).where(and(
      eq(outboxEvents.eventType, "security.notice.requested"),
      sql`${outboxEvents.payload}->>'userId' = ${user.id}`,
    ));
    vi.stubEnv("AUTHORITY_LOG_DIR", journal);
    vi.mocked(mail.isEmailServiceConfigured).mockReturnValue(true);
    vi.mocked(mail.sendEmail).mockClear();
    try {
      await db.insert(userNotificationPreferences).values({
        userId: user.id, notificationType: "password_changed", inAppEnabled: true, emailEnabled: true,
      });
      expect(await readNotices()).toEqual([]);

      // Use the DB clock the dispatcher observes. Tokyo (UTC+9) and Lusaka (UTC+2)
      // have no DST, so the four-hour window covers exactly one zone with ample margin.
      const { rows: [{ epoch }] } = await pool.query("SELECT extract(epoch FROM clock_timestamp()) AS epoch");
      const center = Math.floor(Number(epoch) / 60) * 60_000;
      const startsAt = center - 2 * 3_600_000;
      const endsAt = center + 2 * 3_600_000;
      const wallTime = (instant: number) => new Date(instant + windowOffsetHours * 3_600_000).toISOString().slice(11, 16);
      const settings = { enabled: true, startTime: wallTime(startsAt), endTime: wallTime(endsAt), timezone: "Asia/Tokyo" };
      const saved = await request(app).put("/api/notifications/quiet-hours").set("Cookie", user.cookie).send(settings).expect(200);
      expect(saved.body.data).toEqual(settings);
      const [quiet] = await db.select().from(userQuietHours).where(eq(userQuietHours.userId, user.id));
      expect(quiet).toMatchObject({ ...settings, startTime: settings.startTime + ":00", endTime: settings.endTime + ":00" });
      const [profile] = await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, user.id));
      expect(profile.timezone).toBe("Africa/Lusaka");

      await change(user).expect(200);
      const audits = await db.select().from(securityAuditLogs).where(and(
        eq(securityAuditLogs.userId, user.id), eq(securityAuditLogs.eventType, "PASSWORD_CHANGE"),
      ));
      expect(audits).toHaveLength(1);
      expect(audits[0].createdAt).toBeInstanceOf(Date);
      const events = await readNotices();
      expect(events).toHaveLength(1);
      const [event] = events;
      expect(event).toMatchObject({
        aggregateType: "security_audit", aggregateId: audits[0].id, status: "pending",
        retryCount: 0, lastError: null, nextRetryAt: null, dispatchStartedAt: null,
      });
      expect(event.payload).toEqual({
        version: 1, userId: user.id, kind: "password_changed", channel: "email",
        recipient: user.email, occurredAt: audits[0].createdAt?.toISOString(),
      });
      expect(mail.sendEmail).not.toHaveBeenCalled();

      // Keep the actual queue predicate and avoid letting its batch limit mask
      // eligibility. Only pass this fixture's event to the dispatcher.
      const selectPending = outboxEventService.getPendingEvents.bind(outboxEventService);
      const selectFixtureEvent = async () => {
        const { rows: [{ count }] } = await pool.query("SELECT count(*) AS count FROM outbox_events");
        return (await selectPending(Number(count) + 1)).filter(({ id }) => id === event.id);
      };
      const selector = vi.spyOn(outboxEventService, "getPendingEvents").mockImplementation(selectFixtureEvent);
      try {
        expect(await selectFixtureEvent()).toEqual([event]);
        expect(await processEvents()).toBe(defer ? 0 : 1);
        const outcome = await readNotices();
        expect(outcome).toEqual([expect.objectContaining({
          id: event.id, aggregateId: event.aggregateId, payload: event.payload, retryCount: 0,
        })]);
        const [persisted] = outcome;
        if (defer) {
          expect(persisted).toMatchObject({
            status: "pending", lastError: "quiet_hours_deferred", nextRetryAt: new Date(endsAt),
            processedAt: null, dispatchStartedAt: null, dispatchGeneration: 0,
          });
          expect(mail.sendEmail).not.toHaveBeenCalled();
        } else {
          expect(persisted).toMatchObject({ status: "completed", lastError: null, nextRetryAt: null, dispatchGeneration: 1 });
          expect(mail.sendEmail).toHaveBeenCalledTimes(1);
          expect(mail.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: user.email, subject: "Password changed" }));
        }
        expect(await selectFixtureEvent()).toEqual([]);
        expect(await processEvents()).toBe(0);
        expect(await readNotices()).toEqual(outcome);
        expect(mail.sendEmail).toHaveBeenCalledTimes(defer ? 0 : 1);
      } finally {
        selector.mockRestore();
      }
    } finally {
      vi.mocked(mail.isEmailServiceConfigured).mockReturnValue(false);
      vi.unstubAllEnvs();
      await rm(journal, { recursive: true, force: true });
      await db.delete(auditLogs).where(eq(auditLogs.userId, user.id));
    }
  }, 30_000);

  it("releases the same signed password notice when the saved quiet hours end", async () => {
    const user = await fixture();
    const journal = await mkdtemp(join(tmpdir(), "pfa-signed-notice-release-"));
    const readNotices = () => db.select().from(outboxEvents).where(and(
      eq(outboxEvents.eventType, "security.notice.requested"),
      sql`${outboxEvents.payload}->>'userId' = ${user.id}`,
    ));
    const readQuietHours = () => db.select().from(userQuietHours).where(eq(userQuietHours.userId, user.id));
    const readAudits = () => db.select().from(securityAuditLogs).where(and(
      eq(securityAuditLogs.userId, user.id), eq(securityAuditLogs.eventType, "PASSWORD_CHANGE"),
    ));
    const readDatabaseTime = async () => {
      const { rows: [{ epoch_ms }] } = await pool.query<{ epoch_ms: string }>(
        "SELECT extract(epoch FROM clock_timestamp()) * 1000 AS epoch_ms",
      );
      return Number(epoch_ms);
    };
    vi.stubEnv("AUTHORITY_LOG_DIR", journal);
    vi.mocked(mail.isEmailServiceConfigured).mockReturnValue(true);
    vi.mocked(mail.sendEmail).mockClear();
    try {
      await db.insert(userNotificationPreferences).values({
        userId: user.id, notificationType: "password_changed", inAppEnabled: true, emailEnabled: true,
      });
      expect(await readNotices()).toEqual([]);
      const [profile] = await db.select({ timezone: users.timezone }).from(users).where(eq(users.id, user.id));
      expect(profile.timezone).toBe("Africa/Lusaka");

      // Leave at least 30 seconds for the signed writes, deferral and early retry.
      // Tokyo is seven hours ahead of the profile zone year-round.
      const minuteMs = 60_000;
      const setupMarginMs = 30_000;
      const endsAt = Math.ceil((await readDatabaseTime() + setupMarginMs) / minuteMs) * minuteMs;
      const tokyoTime = (instant: number) => new Date(instant + 9 * 3_600_000).toISOString().slice(11, 16);
      const settings = {
        enabled: true, startTime: tokyoTime(endsAt - 4 * minuteMs), endTime: tokyoTime(endsAt), timezone: "Asia/Tokyo",
      };
      const saved = await request(app).put("/api/notifications/quiet-hours").set("Cookie", user.cookie).send(settings).expect(200);
      expect(saved.body.data).toEqual(settings);
      const quietHours = await readQuietHours();
      expect(quietHours).toEqual([expect.objectContaining({
        ...settings, startTime: settings.startTime + ":00", endTime: settings.endTime + ":00",
      })]);

      await change(user).expect(200);
      const audits = await readAudits();
      expect(audits).toHaveLength(1);
      const [audit] = audits;
      const events = await readNotices();
      expect(events).toHaveLength(1);
      const [event] = events;
      const identity = { id: event.id, aggregateType: "security_audit", aggregateId: audit.id };
      const unclaimed = { retryCount: 0, dispatchGeneration: 0, dispatchStartedAt: null, processedAt: null };
      expect(event).toMatchObject({ ...identity, ...unclaimed, status: "pending", lastError: null, nextRetryAt: null });
      expect(event.payload).toEqual({
        version: 1, userId: user.id, kind: "password_changed", channel: "email",
        recipient: user.email, occurredAt: audit.createdAt?.toISOString(),
      });
      expect(mail.sendEmail).not.toHaveBeenCalled();

      // Give the real selector room for the whole queue, then dispatch only this fixture.
      const selectFixtureEvent = async () => {
        const { rows: [{ count }] } = await pool.query<{ count: number }>("SELECT count(*)::int AS count FROM outbox_events");
        return (await outboxEventService.getPendingEvents(count + 1)).filter(({ id }) => id === event.id);
      };
      expect(await selectFixtureEvent()).toEqual([event]);
      expect(await dispatchSecurityNotice(event.id)).toBe(false);
      const deferredEvents = await readNotices();
      expect(deferredEvents).toHaveLength(1);
      const [deferred] = deferredEvents;
      expect(deferred).toMatchObject({
        ...identity, ...unclaimed, status: "pending", lastError: "quiet_hours_deferred",
        nextRetryAt: new Date(endsAt), dispatchClaimToken: null, dispatchLeaseUntil: null,
      });
      expect(deferred.payload).toEqual(event.payload);
      expect(mail.sendEmail).not.toHaveBeenCalled();
      expect(await selectFixtureEvent()).toEqual([]);
      expect(await dispatchSecurityNotice(event.id)).toBe(false);
      expect(await readNotices()).toEqual(deferredEvents);
      expect(mail.sendEmail).not.toHaveBeenCalled();

      // The DB clock still precedes the stored retry time after the early checks.
      const retryAt = deferred.nextRetryAt!;
      const remainingMs = retryAt.getTime() - await readDatabaseTime();
      expect(remainingMs).toBeGreaterThan(0);
      expect(remainingMs).toBeLessThanOrEqual(minuteMs + setupMarginMs);
      await pause(remainingMs + 250);
      expect(await readDatabaseTime()).toBeGreaterThanOrEqual(retryAt.getTime());

      const ready = await selectFixtureEvent();
      expect(ready).toEqual(deferredEvents);
      expect(mail.sendEmail).not.toHaveBeenCalled();
      expect(await dispatchSecurityNotice(ready[0].id)).toBe(true);
      const completedEvents = await readNotices();
      expect(completedEvents).toHaveLength(1);
      const [completed] = completedEvents;
      expect(completed).toMatchObject({
        ...identity, status: "completed", retryCount: 0, lastError: null, nextRetryAt: null,
        dispatchGeneration: 1, processedAt: expect.any(Date),
      });
      expect(completed.payload).toEqual(event.payload);
      expect(completed.dispatchStartedAt?.getTime()).toBeGreaterThanOrEqual(retryAt.getTime());
      expect(mail.sendEmail).toHaveBeenCalledTimes(1);
      expect(mail.sendEmail).toHaveBeenCalledWith(expect.objectContaining({ to: user.email, subject: "Password changed" }));

      expect(await selectFixtureEvent()).toEqual([]);
      expect(await dispatchSecurityNotice(event.id)).toBe(false);
      expect(await readNotices()).toEqual(completedEvents);
      expect(await readAudits()).toEqual(audits);
      expect(await readQuietHours()).toEqual(quietHours);
      expect(mail.sendEmail).toHaveBeenCalledTimes(1);
    } finally {
      vi.mocked(mail.isEmailServiceConfigured).mockReturnValue(false);
      vi.mocked(mail.sendEmail).mockClear();
      vi.unstubAllEnvs();
      try {
        await db.delete(auditLogs).where(eq(auditLogs.userId, user.id));
      } finally {
        await rm(journal, { recursive: true, force: true });
      }
    }
  }, 120_000);
});
