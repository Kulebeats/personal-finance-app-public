/**
 * R19 post-backup replay, end to end on real Postgres (owner decisions O5/O4/O2, 10 Dec 2026).
 *
 * The real password change and erasure record themselves in the authority log; a change the log
 * cannot record is refused. The replayer then treats this database as the restored one: it signs
 * everyone out, locks a user whose password changed after the backup until forgot-password, and
 * erases again an account erased after the backup. A second run changes nothing.
 */
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, sql } from "drizzle-orm";
import { householdMembers, households, securityAuditLogs, systemRoles, userPushSubscriptions, userSystemRoles, users } from "@shared/schema";
import { isDispatchableSubscription } from "../../../services/notification/push-subscriptions";
import { db, pool } from "../../../db";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { createSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { AUTHORITY_LOG_FILE, parseAuthorityLog, recordAuthorityCommitted, recordAuthorityIntent } from "../authorityLog";
import { replayAuthorityLog } from "../restoreReplay";
import { RESTORE_HOLD_MESSAGE, RESTORE_HOLD_UNTIL, RESTORE_LOCK_MESSAGE, RESTORE_LOCK_UNTIL } from "../restoreLock";
import { releaseRestoreHold } from "../restoreRelease";

const password = "SyntheticReplayFirst123!";
const changed = "SyntheticReplaySecond456!";
const recovered = "SyntheticReplayThird789!";
const changer = { id: randomUUID(), householdId: randomUUID(), email: "" };
const leaver = { id: randomUUID(), householdId: randomUUID(), email: "" };
/** Changed address after the backup: held for an operator. */
const mover = { id: randomUUID(), householdId: randomUUID(), email: "" };
/** Erasure the log saw start but not commit: held; the operator decides. */
const doubter = { id: randomUUID(), householdId: randomUUID(), email: "" };
/** Both: an address change and an erasure that may have committed. A mailbox check settles only the first. */
const mixed = { id: randomUUID(), householdId: randomUUID(), email: "" };
let mixedErasureId = "";
const everyone = [changer, leaver, mover, doubter, mixed];
let app: Awaited<ReturnType<typeof getTestApp>>;
let scratch: string;
let admin: SignedHousehold | undefined;

const logFile = () => path.join(scratch, AUTHORITY_LOG_FILE);
const readRecords = async () => parseAuthorityLog(await fs.readFile(logFile(), "utf8")).records;
const userRow = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0];
const sessionCount = async () => Number((await pool.query('SELECT count(*)::int AS n FROM "session"')).rows[0].n);
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
/** Stage a pending e-mail change with a known link token, as a restore could bring one back. */
async function stagePendingEmailChange(userId: string, token: string): Promise<void> {
  await pool.query("UPDATE users SET pending_email = $2, email_verification_token = $3, email_verification_expiry = now() + interval '1 hour' WHERE id = $1",
    [userId, `taken-${randomUUID()}@example.invalid`, sha256(token)]);
}
const login = (email: string, secret: string) => request(app).post("/api/auth/login").send({ email, password: secret });

async function seedUser(user: typeof changer, label: string, role: "owner" | "member" = "owner"): Promise<void> {
  user.email = `replay-${label}-${user.id}@example.invalid`;
  if (role === "owner") {
    await db.insert(households).values({ id: user.householdId, name: `Synthetic replay ${label}`, currency: "ZMW" });
  }
  await db.insert(users).values({
    id: user.id, email: user.email, username: `replay-${label}-${user.id}`, passwordHash: await hashPassword(password), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId: user.id, householdId: user.householdId, role });
}

async function signIn(email: string, secret: string): Promise<string> {
  const response = await login(email, secret).expect(200);
  return (response.headers["set-cookie"] as unknown as string[]).join("; ");
}

beforeAll(async () => {
  app = await getTestApp();
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-authority-replay-"));
  await seedUser(changer, "changer");
  await seedUser(leaver, "leaver");
  await seedUser(mover, "mover");
  await seedUser(doubter, "doubter");
  await seedUser(mixed, "mixed");
}, 60_000);

afterEach(() => vi.unstubAllEnvs());

afterAll(async () => {
  const ids = everyone.map((user) => user.id);
  await pool.query(`DELETE FROM "session" WHERE sess->>'userId' = ANY($1)`, [ids]);
  await db.execute(sql`DELETE FROM password_reset_tokens WHERE user_id IN ${ids}`);
  await db.execute(sql`DELETE FROM password_history WHERE user_id IN ${ids}`);
  await db.delete(userPushSubscriptions).where(inArray(userPushSubscriptions.userId, ids));
  await db.delete(householdMembers).where(inArray(householdMembers.userId, ids));
  await db.execute(sql`DELETE FROM audit_logs WHERE user_id IN ${ids}`);
  await db.execute(sql`DELETE FROM outbox_events WHERE payload->>'userId' IN ${ids}`);
  await db.delete(securityAuditLogs).where(inArray(securityAuditLogs.userId, ids));
  await db.delete(securityAuditLogs).where(inArray(securityAuditLogs.targetUserId, ids));
  await db.delete(users).where(inArray(users.id, ids));
  if (admin) await admin.cleanup(async () => { await db.delete(userSystemRoles).where(eq(userSystemRoles.userId, admin!.userId)); });
  await db.delete(households).where(inArray(households.id, everyone.map((user) => user.householdId)));
  await fs.rm(scratch, { recursive: true, force: true });
}, 60_000);

async function changePassword(cookie: string, from: string, to: string) {
  await request(app).post("/api/settings/security/step-up").set("Cookie", cookie).send({ password: from }).expect(200);
  return request(app).put("/api/settings/security/password").set("Cookie", cookie).send({ currentPassword: from, newPassword: to, confirmPassword: to });
}

describe("recording", () => {
  it("refuses a password change the log cannot record and leaves the password as it was", async () => {
    const blocked = path.join(scratch, "a-file-not-a-directory");
    await fs.writeFile(blocked, "x");
    vi.stubEnv("AUTHORITY_LOG_DIR", blocked);
    const before = (await userRow(changer.id)).passwordHash;

    const response = await changePassword(await signIn(changer.email, password), password, changed);

    expect(response.status).toBeGreaterThanOrEqual(500);
    expect((await userRow(changer.id)).passwordHash).toBe(before);
  }, 30_000);

  it("records a real password change as intent then committed, with no address or password", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);

    expect((await changePassword(await signIn(changer.email, password), password, changed)).status).toBe(200);

    const records = (await readRecords()).filter((r) => r.userId === changer.id);
    expect(records.map((r) => [r.phase, r.kind])).toEqual([["intent", "password_changed"], ["committed", "password_changed"]]);
    const raw = await fs.readFile(logFile(), "utf8");
    expect(raw).not.toContain(changer.email);
    expect(raw).not.toContain(changed);
  }, 30_000);


  it("records a confirmed e-mail change, and nothing for an initial verification", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    const token = randomUUID();
    await stagePendingEmailChange(leaver.id, token);

    await request(app).post("/api/settings/security/email/verify").send({ token }).expect(200);

    const records = (await readRecords()).filter((r) => r.userId === leaver.id);
    expect(records.map((r) => `${r.kind}:${r.phase}`)).toEqual(["email_changed:intent", "email_changed:committed"]);
    leaver.email = (await userRow(leaver.id)).email;
  }, 30_000);
});

describe("replay on the restored database", () => {
  let since: Date;

  beforeAll(async () => {
    // The backup was taken before the change above; the leaver's erasure after it was lost with the restore.
    since = new Date(Date.now() - 60_000);
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    const id = await recordAuthorityIntent("account_erased", leaver.id);
    await recordAuthorityCommitted(id, "account_erased", leaver.id);
    const moved = await recordAuthorityIntent("email_changed", mover.id);
    await recordAuthorityCommitted(moved, "email_changed", mover.id);
    await recordAuthorityIntent("account_erased", doubter.id);
    const mixedMove = await recordAuthorityIntent("email_changed", mixed.id);
    await recordAuthorityCommitted(mixedMove, "email_changed", mixed.id);
    mixedErasureId = (await recordAuthorityIntent("account_erased", mixed.id))!;
    vi.unstubAllEnvs();
    // An older reset lock must not stand in for the hold the address change needs.
    await db.update(users).set({ lockedUntil: RESTORE_LOCK_UNTIL }).where(eq(users.id, mover.id));
    await signIn(leaver.email, password);
    expect(await sessionCount()).toBeGreaterThan(0);
  }, 30_000);

  it("refuses to run unless the app is held and the session secret was rotated", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    await expect(replayAuthorityLog({ since, sessionSecretRotated: true })).rejects.toThrow(/RESTORE_PENDING/);
    vi.stubEnv("RESTORE_PENDING", "true");
    await expect(replayAuthorityLog({ since, sessionSecretRotated: false })).rejects.toThrow(/SESSION_SECRET/);
  });

  it("signs everyone out, voids restored links, locks or holds the changed users, erases again, and ends unresolved", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    vi.stubEnv("RESTORE_PENDING", "true");
    // An attacker's e-mail change from before the backup, which the user's later password change had cleared.
    const restoredLink = randomUUID();
    await stagePendingEmailChange(changer.id, restoredLink);
    // A device the user removed after the backup (its session gone), and a row saved before sessions were recorded.
    const revokedDevice = { endpoint: `https://fcm.googleapis.com/fcm/send/revoked-${randomUUID()}`, keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" } };
    const legacyDevice = { endpoint: `https://fcm.googleapis.com/fcm/send/legacy-${randomUUID()}`, keys: { p256dh: "synthetic-p256dh", auth: "synthetic-auth" } };
    await db.insert(userPushSubscriptions).values([
      { userId: changer.id, ...revokedDevice, sessionIdHash: sha256(`revoked-${randomUUID()}`) },
      { userId: mover.id, ...legacyDevice, sessionIdHash: null },
    ]);

    const report = await replayAuthorityLog({ since, sessionSecretRotated: true });

    // The leaver changed e-mail before erasing: held first, then erased.
    expect(report.locked).toEqual([changer.id]);
    expect([...report.held].sort()).toEqual([leaver.id, mover.id, doubter.id, mixed.id].sort());
    expect(report).toMatchObject({ outcome: "unresolved", erased: [leaver.id], alreadyErased: [], missingUsers: [] });
    expect([...report.unconfirmedErasureUserIds].sort()).toEqual([doubter.id, mixed.id].sort());
    expect([...report.unresolvedErasureUserIds].sort()).toEqual([doubter.id, mixed.id].sort());
    expect((await userRow(mover.id)).lockedUntil?.getTime()).toBe(RESTORE_HOLD_UNTIL.getTime());
    expect((await userRow(doubter.id)).erasedAt).toBeNull();
    expect(report.sessionsDeleted).toBeGreaterThan(0);
    expect(await sessionCount()).toBe(0);
    expect(report.pushSubscriptionsRemoved).toBeGreaterThanOrEqual(2);
    expect(await db.select().from(userPushSubscriptions).where(inArray(userPushSubscriptions.userId, [changer.id, mover.id]))).toEqual([]);
    // Synthetic no-delivery evidence: neither restored device may be sent to.
    expect(await isDispatchableSubscription(changer.id, revokedDevice)).toBe(false);
    expect(await isDispatchableSubscription(mover.id, legacyDevice)).toBe(false);
    expect((await userRow(changer.id)).lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
    expect((await userRow(leaver.id)).erasedAt).not.toBeNull();
    expect(report.erasureFailures).toEqual([]);

    expect(report.challengesVoided.pendingEmailChanges).toBeGreaterThanOrEqual(1);
    expect((await userRow(changer.id)).pendingEmail).toBeNull();
    vi.stubEnv("RESTORE_PENDING", "false"); // admission: the restored link must now be dead
    await request(app).post("/api/settings/security/email/verify").send({ token: restoredLink }).expect(400);

    const audits = await db.select().from(securityAuditLogs).where(eq(securityAuditLogs.targetUserId, changer.id));
    expect(audits.filter((row) => row.eventType === "ACCOUNT_LOCKED" && (row.details as { reason?: string })?.reason === "restore_replay")).toHaveLength(1);
    // The re-erasure ran the real erasure, which logs itself.
    const erasures = (await readRecords()).filter((r) => r.userId === leaver.id && r.kind === "account_erased");
    expect(erasures.map((r) => r.phase)).toEqual(["intent", "committed", "intent", "committed"]);
  }, 60_000);

  it("writes nothing on a second run: no lock, timestamp or audit row", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    vi.stubEnv("RESTORE_PENDING", "true");
    const ids = [changer.id, mover.id, doubter.id, mixed.id];
    const stamps = async () => (await db.select({ id: users.id, updatedAt: users.updatedAt }).from(users).where(inArray(users.id, ids)))
      .map((row) => `${row.id}:${row.updatedAt?.getTime()}`).sort();
    const audits = async () => (await db.select({ id: securityAuditLogs.id }).from(securityAuditLogs)
      .where(inArray(securityAuditLogs.targetUserId, ids))).length;
    const [stampsBefore, auditsBefore] = [await stamps(), await audits()];

    const report = await replayAuthorityLog({ since, sessionSecretRotated: true });

    expect(report).toMatchObject({
      outcome: "unresolved", sessionsDeleted: 0, pushSubscriptionsRemoved: 0, locked: [], held: [], erased: [], alreadyErased: [leaver.id],
    });
    expect(await stamps()).toEqual(stampsBefore);
    expect(await audits()).toBe(auditsBefore);
    expect((await userRow(changer.id)).lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
  }, 60_000);

  it("erases only the unconfirmed erasures the operator names", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    vi.stubEnv("RESTORE_PENDING", "true");
    await expect(replayAuthorityLog({ since, sessionSecretRotated: true, eraseUnconfirmed: [changer.id] }))
      .rejects.toThrow(/no unconfirmed erasure/);

    const report = await replayAuthorityLog({ since, sessionSecretRotated: true, eraseUnconfirmed: [doubter.id] });

    expect(report).toMatchObject({ outcome: "unresolved", erased: [doubter.id], unresolvedErasureUserIds: [mixed.id], erasureFailures: [] });
    expect((await userRow(doubter.id)).erasedAt).not.toBeNull();
  }, 60_000);

  it("a held user gets no reset link and a hold message, until an operator releases them to a checked address", async () => {
    const tokens = async () => Number((await pool.query("SELECT count(*)::int AS n FROM password_reset_tokens WHERE user_id = $1", [mover.id])).rows[0].n);
    await request(app).post("/api/auth/forgot-password").send({ email: mover.email }).expect(200);
    expect(await tokens()).toBe(0);
    expect(JSON.stringify((await login(mover.email, password).expect(403)).body)).toContain(RESTORE_HOLD_MESSAGE.slice(0, 30));
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    const verified = { mailboxVerifiedBy: "synthetic call ref 1" };
    // A reset-locked user has no held log entry: refused before the account is touched.
    await expect(releaseRestoreHold({ userId: changer.id, ...verified })).rejects.toThrow(/no entry that holds/);
    await expect(releaseRestoreHold({ userId: mover.id, email: changer.email.toUpperCase(), ...verified })).rejects.toThrow(/already uses/);
    await expect(releaseRestoreHold({ userId: mover.id, mailboxVerifiedBy: "" })).rejects.toThrow(/mailbox-verified-by/);

    const before = (await readRecords()).length;
    const checked = `checked-${mover.id}@example.invalid`;
    expect(await releaseRestoreHold({ userId: mover.id, email: checked, ...verified }))
      .toEqual({ released: mover.id, addressChanged: true, settled: 1 });

    const row = await userRow(mover.id);
    expect(row).toMatchObject({ email: checked, emailVerified: true });
    expect(row.lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
    expect((await readRecords()).slice(before).map((r) => `${r.userId === mover.id}:${r.kind}:${r.phase}`))
      .toEqual(["true:email_changed:intent", "true:email_changed:committed"]);
    const unlocked = (await db.select().from(securityAuditLogs).where(eq(securityAuditLogs.targetUserId, mover.id)))
      .filter((audit) => audit.eventType === "ACCOUNT_UNLOCKED");
    expect(unlocked).toHaveLength(1);
    expect(unlocked[0].details).toMatchObject({ reason: "restore_release", addressChanged: true });
    const settledEntries = (unlocked[0].details as { settled: { decision: string; evidence: string }[] }).settled;
    expect(settledEntries.map((entry) => `${entry.decision}:${entry.evidence}`))
      .toEqual(["mailbox_verified:synthetic call ref 1", "mailbox_verified:synthetic call ref 1"]);
    await request(app).post("/api/auth/forgot-password").send({ email: checked }).expect(200);
    expect(await tokens()).toBe(1);

    // The release binds to the log entries it resolved: a rerun does not hold the user again,
    // not even for the address change the release itself logged.
    vi.stubEnv("RESTORE_PENDING", "true");
    const rerun = await replayAuthorityLog({ since, sessionSecretRotated: true });
    expect(rerun).toMatchObject({ outcome: "unresolved", unresolvedErasureUserIds: [mixed.id], held: [], locked: [] });
    expect((await userRow(mover.id)).lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
  }, 60_000);

  it("a mailbox check never settles an uncertain erasure; only an event-bound erasure decision does", async () => {
    const unlockRows = async () => (await db.select({ id: securityAuditLogs.id }).from(securityAuditLogs)
      .where(and(eq(securityAuditLogs.targetUserId, mixed.id), eq(securityAuditLogs.eventType, "ACCOUNT_UNLOCKED")))).length;
    const unchanged = async () => {
      expect((await userRow(mixed.id)).lockedUntil?.getTime()).toBe(RESTORE_HOLD_UNTIL.getTime());
      expect(await unlockRows()).toBe(0);
    };
    const mailbox = { mailboxVerifiedBy: "synthetic call ref 2" };

    // No authority log: refused, nothing changes.
    vi.stubEnv("AUTHORITY_LOG_DIR", path.join(scratch, "empty"));
    await fs.mkdir(path.join(scratch, "empty"), { recursive: true });
    await expect(releaseRestoreHold({ userId: mixed.id, ...mailbox })).rejects.toThrow(/unreadable/);
    await unchanged();

    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    await expect(releaseRestoreHold({ userId: mixed.id, ...mailbox })).rejects.toThrow(/still undecided/);
    await expect(releaseRestoreHold({ userId: mixed.id, ...mailbox, keepErasures: [randomUUID()], erasureEvidence: "synthetic ticket 7" }))
      .rejects.toThrow(/names no unconfirmed erasure/);
    await expect(releaseRestoreHold({ userId: mixed.id, ...mailbox, keepErasures: [mixedErasureId] })).rejects.toThrow(/erasure-evidence/);
    await unchanged();

    expect(await releaseRestoreHold({ userId: mixed.id, ...mailbox, keepErasures: [mixedErasureId], erasureEvidence: "synthetic ticket 7" }))
      .toEqual({ released: mixed.id, addressChanged: false, settled: 2 });

    vi.stubEnv("RESTORE_PENDING", "true");
    const rerun = await replayAuthorityLog({ since, sessionSecretRotated: true });
    expect(rerun).toMatchObject({ outcome: "complete", unresolvedErasureUserIds: [], held: [], locked: [] });
    expect((await userRow(mixed.id)).lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
  }, 60_000);

  it("an administrator cannot lift a restore lock", async () => {
    admin = await createSignedHousehold("replay-admin");
    await db.insert(systemRoles).values({ name: "super_admin" }).onConflictDoNothing();
    const [{ id: roleId }] = await db.select({ id: systemRoles.id }).from(systemRoles).where(eq(systemRoles.name, "super_admin"));
    await db.insert(userSystemRoles).values({ userId: admin.userId, roleId });

    const response = await request(admin.app).post(`/api/admin/users/${changer.id}/unlock`).set(admin.headers)
      .send({ reason: "Synthetic test of the restore lock" }).expect(409);

    expect(response.body).toMatchObject({ success: false, error: { code: "RESTORE_LOCK" } });
    expect((await userRow(changer.id)).lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
  }, 60_000);

  it("replays post-cut erasure of a restored recap capture without deleting the survivor's capture", async () => {
    const householdId = randomUUID();
    const survivor = { id: randomUUID(), householdId, email: "" };
    const erasedMember = { id: randomUUID(), householdId, email: "" };
    everyone.push(survivor, erasedMember);
    await seedUser(survivor, "recap-survivor");
    await seedUser(erasedMember, "recap-erased", "member");

    const since = new Date(Date.now() - 60_000);
    const capturedAt = new Date(since.getTime() - 60_000).toISOString();
    const sections = (amount: string) => JSON.stringify({
      netWorth: { status: "unavailable", reason: "FINANCIAL_DATA_UNAVAILABLE" },
      spending: { status: "available", facts: { total: { amount, currency: "ZMW" } }, provenance: { transactionIds: [randomUUID()] } },
    });
    await pool.query(
      `INSERT INTO public.weekly_recap_period_captures
       (household_id, recipient_user_id, period_start, period_end, reporting_currency, sections, captured_at)
       VALUES ($1, $2, '2024-02-26', '2024-03-03', 'ZMW', $4::jsonb, $6::timestamptz),
              ($1, $3, '2024-02-26', '2024-03-03', 'ZMW', $5::jsonb, $6::timestamptz)`,
      [householdId, survivor.id, erasedMember.id, sections("11.11"), sections("22.22"), capturedAt],
    );
    const captures = async (userId: string) => (await pool.query(
      "SELECT to_jsonb(c) AS capture FROM public.weekly_recap_period_captures c WHERE recipient_user_id = $1",
      [userId],
    )).rows;
    const survivorBefore = await captures(survivor.id);
    expect(survivorBefore).toHaveLength(1);
    expect(await captures(erasedMember.id)).toHaveLength(1);

    const recapLog = path.join(scratch, "recap-capture");
    await fs.mkdir(recapLog);
    vi.stubEnv("AUTHORITY_LOG_DIR", recapLog);
    vi.stubEnv("RESTORE_PENDING", "true");
    const event = await recordAuthorityIntent("account_erased", erasedMember.id);
    expect(event).not.toBeNull();
    await recordAuthorityCommitted(event, "account_erased", erasedMember.id);

    const replay = await replayAuthorityLog({ since, sessionSecretRotated: true });
    expect(replay).toMatchObject({ outcome: "complete", erased: [erasedMember.id], erasureFailures: [] });
    expect((await userRow(erasedMember.id))?.erasedAt).toBeInstanceOf(Date);
    expect(await captures(erasedMember.id)).toEqual([]);
    expect(await captures(survivor.id)).toEqual(survivorBefore);
    const repeat = await replayAuthorityLog({ since, sessionSecretRotated: true });
    expect(repeat).toMatchObject({ outcome: "complete", erased: [], alreadyErased: [erasedMember.id], erasureFailures: [] });
    expect(await captures(erasedMember.id)).toEqual([]);
    expect(await captures(survivor.id)).toEqual(survivorBefore);
  }, 60_000);

  it("refuses the locked user's password, even the right one, and any e-mail link, until forgot-password clears the lock", async () => {
    const refused = await login(changer.email, changed).expect(403);
    expect(JSON.stringify(refused.body)).toContain(RESTORE_LOCK_MESSAGE.slice(0, 30));
    const lateLink = randomUUID();
    await stagePendingEmailChange(changer.id, lateLink);
    await request(app).post("/api/settings/security/email/verify").send({ token: lateLink }).expect(400);
    await pool.query("UPDATE users SET pending_email = NULL, email_verification_token = NULL, email_verification_expiry = NULL WHERE id = $1", [changer.id]);

    const token = randomUUID();
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    const before = (await readRecords()).length;
    await pool.query("INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [changer.id, sha256(token)]);
    await request(app).post("/api/auth/reset-password").send({ token, newPassword: recovered }).expect(200);
    // The reset is itself a post-backup password change for the next restore.
    expect((await readRecords()).slice(before).map((r) => `${r.userId === changer.id}:${r.kind}:${r.phase}`))
      .toEqual(["true:password_changed:intent", "true:password_changed:committed"]);

    expect((await userRow(changer.id)).lockedUntil).toBeNull();
    await login(changer.email, recovered).expect(200);
  }, 60_000);
});
