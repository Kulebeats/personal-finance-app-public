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
import { eq, inArray, sql } from "drizzle-orm";
import { householdMembers, households, users } from "@shared/schema";
import { db, pool } from "../../../db";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { AUTHORITY_LOG_FILE, parseAuthorityLog, recordAuthorityCommitted, recordAuthorityIntent } from "../authorityLog";
import { replayAuthorityLog } from "../restoreReplay";
import { RESTORE_LOCK_MESSAGE, RESTORE_LOCK_UNTIL } from "../restoreLock";

const password = "SyntheticReplayFirst123!";
const changed = "SyntheticReplaySecond456!";
const recovered = "SyntheticReplayThird789!";
const changer = { id: randomUUID(), householdId: randomUUID(), email: "" };
const leaver = { id: randomUUID(), householdId: randomUUID(), email: "" };
let app: Awaited<ReturnType<typeof getTestApp>>;
let scratch: string;

const logFile = () => path.join(scratch, AUTHORITY_LOG_FILE);
const readRecords = async () => parseAuthorityLog(await fs.readFile(logFile(), "utf8")).records;
const userRow = async (id: string) => (await db.select().from(users).where(eq(users.id, id)))[0];
const sessionCount = async () => Number((await pool.query('SELECT count(*)::int AS n FROM "session"')).rows[0].n);
const login = (email: string, secret: string) => request(app).post("/api/auth/login").send({ email, password: secret });

async function seedUser(user: typeof changer, label: string): Promise<void> {
  user.email = `replay-${label}-${user.id}@example.invalid`;
  await db.insert(households).values({ id: user.householdId, name: `Synthetic replay ${label}`, currency: "ZMW" });
  await db.insert(users).values({
    id: user.id, email: user.email, username: `replay-${label}-${user.id}`, passwordHash: await hashPassword(password), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId: user.id, householdId: user.householdId, role: "owner" });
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
}, 60_000);

afterEach(() => vi.unstubAllEnvs());

afterAll(async () => {
  const ids = [changer.id, leaver.id];
  await pool.query(`DELETE FROM "session" WHERE sess->>'userId' = ANY($1)`, [ids]);
  await db.execute(sql`DELETE FROM password_reset_tokens WHERE user_id IN (${changer.id}, ${leaver.id})`);
  await db.execute(sql`DELETE FROM password_history WHERE user_id IN (${changer.id}, ${leaver.id})`);
  await db.delete(householdMembers).where(inArray(householdMembers.userId, ids));
  await db.execute(sql`DELETE FROM audit_logs WHERE user_id IN (${changer.id}, ${leaver.id})`).catch(() => undefined);
  await db.execute(sql`DELETE FROM security_audit_logs WHERE user_id IN (${changer.id}, ${leaver.id})`).catch(() => undefined);
  await db.execute(sql`DELETE FROM outbox_events WHERE payload->>'userId' IN (${changer.id}, ${leaver.id})`).catch(() => undefined);
  await db.delete(users).where(inArray(users.id, ids)).catch(() => undefined);
  await db.delete(households).where(inArray(households.id, [changer.householdId, leaver.householdId]));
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
    await pool.query("UPDATE users SET pending_email = $2, email_verification_token = $3, email_verification_expiry = now() + interval '1 hour' WHERE id = $1",
      [leaver.id, `moved-${leaver.id}@example.invalid`, createHash("sha256").update(token).digest("hex")]);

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
    vi.unstubAllEnvs();
    await signIn(leaver.email, password);
    expect(await sessionCount()).toBeGreaterThan(0);
  }, 30_000);

  it("refuses to run unless the app is held and the session secret was rotated", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    await expect(replayAuthorityLog({ since, sessionSecretRotated: true })).rejects.toThrow(/RESTORE_PENDING/);
    vi.stubEnv("RESTORE_PENDING", "true");
    await expect(replayAuthorityLog({ since, sessionSecretRotated: false })).rejects.toThrow(/SESSION_SECRET/);
  });

  it("signs everyone out, locks the changed password until reset, and erases the account again", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    vi.stubEnv("RESTORE_PENDING", "true");

    const report = await replayAuthorityLog({ since, sessionSecretRotated: true });

    // The leaver changed e-mail before erasing: locked first, then erased.
    expect([...report.locked].sort()).toEqual([changer.id, leaver.id].sort());
    expect(report).toMatchObject({ erased: [leaver.id], alreadyErased: [], missingUsers: [], unconfirmedErasureUserIds: [] });
    expect(report.sessionsDeleted).toBeGreaterThan(0);
    expect(await sessionCount()).toBe(0);
    expect((await userRow(changer.id)).lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
    expect((await userRow(leaver.id)).erasedAt).not.toBeNull();
  }, 60_000);

  it("changes nothing on a second run", async () => {
    vi.stubEnv("AUTHORITY_LOG_DIR", scratch);
    vi.stubEnv("RESTORE_PENDING", "true");

    const report = await replayAuthorityLog({ since, sessionSecretRotated: true });

    expect(report).toMatchObject({ sessionsDeleted: 0, erased: [], alreadyErased: [leaver.id] });
    expect((await userRow(changer.id)).lockedUntil?.getTime()).toBe(RESTORE_LOCK_UNTIL.getTime());
  }, 60_000);

  it("refuses the locked user's password, even the right one, until forgot-password clears the lock", async () => {
    const refused = await login(changer.email, changed).expect(403);
    expect(JSON.stringify(refused.body)).toContain(RESTORE_LOCK_MESSAGE.slice(0, 30));

    const token = randomUUID();
    await pool.query("INSERT INTO password_reset_tokens (user_id, token_hash, expires_at) VALUES ($1, $2, now() + interval '1 hour')",
      [changer.id, createHash("sha256").update(token).digest("hex")]);
    await request(app).post("/api/auth/reset-password").send({ token, newPassword: recovered }).expect(200);

    expect((await userRow(changer.id)).lockedUntil).toBeNull();
    await login(changer.email, recovered).expect(200);
  }, 60_000);
});
