/**
 * AH-11 / R06: a resend during mail refusal or unavailability keeps the code already sent.
 *
 * The sign-in and the resend share one slot on the user row (`users.mfa_code`).
 * A configured resend replaces the slot, then restores it on refusal.
 * When mail is already unavailable, the resend leaves the existing slot in
 * place. In both cases the member can still use the code already delivered.
 *
 * Real HTTP (supertest against the mounted app) over real PostgreSQL. Email
 * egress is the only replaced boundary. It records accepted codes and can
 * refuse delivery or report that mail is unavailable.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { randomUUID } from "node:crypto";
import { db, pool } from "../../../db";
import { householdMembers, households, users } from "@shared/schema";
import * as auth from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { sendMfaCodeEmail } from "../../../services/emailService";

const mailbox = vi.hoisted(() => [] as Array<{ email: string; code: string }>);
const outage = vi.hoisted(() => ({ configured: true, refusesDelivery: false }));
vi.mock("../../../services/emailService", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../services/emailService")>();
  return {
    ...actual,
    isEmailServiceConfigured: vi.fn(() => outage.configured),
    sendEmail: vi.fn(async () => true),
    sendMfaCodeEmail: vi.fn(async (email: string, code: string) => {
      if (outage.refusesDelivery) return false;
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
async function storedChallenge(userId: string) {
  const { rows: [row] } = await pool.query<{ mfa_code: string | null; mfa_code_expiry: Date | null; row_version: string }>(
    "SELECT mfa_code, mfa_code_expiry, xmin::text AS row_version FROM users WHERE id = $1", [userId],
  );
  return row;
}

describe("AH-11 MFA resend during a mail outage (real HTTP, real PostgreSQL)", { timeout: BCRYPT_HEAVY_TIMEOUT_MS }, () => {
  beforeAll(async () => { app = await getTestApp(); }, 30000);
  beforeEach(() => {
    outage.configured = true;
    outage.refusesDelivery = false;
    vi.mocked(sendMfaCodeEmail).mockClear();
    mailbox.length = 0;
  });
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

  it.each([
    { reason: "provider refusal", configured: true },
    { reason: "mail becoming unavailable", configured: false },
  ])("a resend during $reason answers 503 and the original code still completes sign-in", async ({ configured }) => {
    const userId = randomUUID(), householdId = randomUUID(), email = `ah11-resend-${userId}@example.invalid`;
    await db.insert(households).values({ id: householdId, name: "Synthetic AH-11 resend", currency: "USD" });
    await db.insert(users).values({ id: userId, email, username: `ah11-resend-${userId}`,
      passwordHash: await auth.hashPassword(password), emailVerified: true, mfaEnabled: true, mfaMethod: "email" });
    await db.insert(householdMembers).values({ householdId, userId, role: "owner" });
    created.push({ userId, householdId });

    const signIn = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
    expect(signIn.body.data).toMatchObject({ requiresMfa: true, codeSent: true });
    const cookie = cookieOf(signIn);
    const delivered = mailbox.filter((mail) => mail.email === email);
    expect(delivered).toHaveLength(1);
    expect(sendMfaCodeEmail).toHaveBeenCalledTimes(1);
    const { row_version: deliveredVersion, ...deliveredChallenge } = await storedChallenge(userId);
    expect(deliveredChallenge).toEqual({ mfa_code: expect.any(String), mfa_code_expiry: expect.any(Date) });

    outage.configured = configured;
    outage.refusesDelivery = true;
    const resend = await request(app).post("/api/auth/mfa/resend").set("Cookie", cookie).send({}).expect(503);
    expect(resend.body).toMatchObject({ success: false, error: { code: "SERVICE_UNAVAILABLE" } });
    expect(sendMfaCodeEmail).toHaveBeenCalledTimes(configured ? 2 : 1);
    expect(mailbox.filter((mail) => mail.email === email)).toHaveLength(1);
    const { row_version: resentVersion, ...resentChallenge } = await storedChallenge(userId);
    expect(resentChallenge).toEqual(deliveredChallenge);
    // Replacing the slot and restoring it creates a new PostgreSQL row version.
    if (configured) expect(resentVersion).not.toBe(deliveredVersion);
    else expect(resentVersion).toBe(deliveredVersion);

    const verified = await request(app).post("/api/auth/mfa/verify").set("Cookie", cookie).send({ code: delivered[0].code }).expect(200);
    expect(verified.body.data.user.id).toBe(userId);
    expect(await storedChallenge(userId)).toMatchObject({ mfa_code: null, mfa_code_expiry: null });
  });
});
