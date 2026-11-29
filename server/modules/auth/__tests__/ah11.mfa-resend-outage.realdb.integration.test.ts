/**
 * AH-11 / R06: a resend refused by the mail provider keeps the code already sent.
 *
 * The sign-in and the resend share one slot on the user row (`users.mfa_code`).
 * A resend writes its new code there before mailing it, so a refused mail used
 * to leave only the unsent code, and the code the member already had stopped
 * working even though the resend answered 503. The refused challenge now puts
 * the earlier one back.
 *
 * Real HTTP (supertest against the mounted app) over real PostgreSQL. Email
 * egress is the only replaced boundary: it records each accepted code and,
 * while `outage.isDown` is set, refuses the mail as a provider outage would.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { db, pool } from "../../../db";
import { householdMembers, households, users } from "@shared/schema";
import * as auth from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";

const mailbox = vi.hoisted(() => [] as Array<{ email: string; code: string }>);
const outage = vi.hoisted(() => ({ isDown: false }));
vi.mock("../../../services/emailService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/emailService")>();
  return {
    ...actual,
    isEmailServiceConfigured: vi.fn(() => true),
    sendEmail: vi.fn(async () => true),
    sendMfaCodeEmail: vi.fn(async (email: string, code: string) => {
      if (outage.isDown) return false;
      mailbox.push({ email, code });
      return true;
    }),
  };
});

const password = "SyntheticAh11ResendPassword123!";
// bcryptjs cost 12 is ~0.5s per hash or verify; the case hashes and verifies several times.
const BCRYPT_HEAVY_TIMEOUT_MS = 120_000;
const created: Array<{ userId: string; householdId: string }> = [];
let app: Awaited<ReturnType<typeof getTestApp>>;

const cookieOf = (response: request.Response) => (response.headers["set-cookie"] as unknown as string[]).join("; ");
async function storedCode(userId: string): Promise<string | null> {
  const { rows: [row] } = await pool.query("SELECT mfa_code FROM users WHERE id = $1", [userId]);
  return row.mfa_code;
}

describe("AH-11 MFA resend during a mail outage (real HTTP, real PostgreSQL)", { timeout: BCRYPT_HEAVY_TIMEOUT_MS }, () => {
  beforeAll(async () => { app = await getTestApp(); }, 30000);
  afterAll(async () => {
    vi.restoreAllMocks();
    for (const { userId, householdId } of created) {
      await pool.query("DELETE FROM audit_logs WHERE user_id = $1 OR household_id = $2", [userId, householdId]);
      await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1", [userId]);
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1 OR sess->>\'mfaPendingUserId\' = $1', [userId]);
      await pool.query("DELETE FROM household_members WHERE household_id = $1", [householdId]);
      await pool.query("DELETE FROM households WHERE id = $1", [householdId]);
      await pool.query("DELETE FROM users WHERE id = $1", [userId]);
    }
  });

  it("a refused resend answers 503 and the code mailed at sign-in still completes it", async () => {
    const userId = randomUUID(), householdId = randomUUID(), email = `ah11-resend-${userId}@example.invalid`;
    await db.insert(households).values({ id: householdId, name: "Synthetic AH-11 resend", currency: "USD" });
    await db.insert(users).values({ id: userId, email, username: `ah11-resend-${userId}`,
      passwordHash: await auth.hashPassword(password), emailVerified: true, mfaEnabled: true, mfaMethod: "email" });
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
    created.push({ userId, householdId });

    outage.isDown = false;
    const signIn = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    expect(signIn.body.data).toMatchObject({ requiresMfa: true, codeSent: true });
    const cookie = cookieOf(signIn);
    const delivered = mailbox.filter((mail) => mail.email === email);
    expect(delivered).toHaveLength(1);
    const deliveredHash = await storedCode(userId);
    expect(deliveredHash).not.toBeNull();

    outage.isDown = true;
    const resend = await request(app).post("/api/auth/mfa/resend").set("Cookie", cookie).send({});
    outage.isDown = false;
    expect(resend.status).toBe(503);
    expect(resend.body).toMatchObject({ success: false, error: { code: "SERVICE_UNAVAILABLE" } });
    expect(mailbox.filter((mail) => mail.email === email)).toHaveLength(1);
    expect(await storedCode(userId)).toBe(deliveredHash);

    await request(app).post("/api/auth/mfa/verify").set("Cookie", cookie).send({ code: delivered[0].code }).expect(200);
    expect(await storedCode(userId)).toBeNull();
  });
});
