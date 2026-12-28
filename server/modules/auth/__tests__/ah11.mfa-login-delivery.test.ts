/**
 * AH-11 / R06: "provider outage yields a safe recovery state" at sign-in.
 *
 * A password-verified sign-in with MFA on stores the challenge and mails the
 * code. When that mail is not accepted, the sign-in must say so (the client
 * then tells the member and offers a resend or a backup code), and a resend
 * that cannot send must fail visibly instead of claiming a code went out.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import type { User } from "@shared/schema";

const mail = vi.hoisted(() => ({ configured: vi.fn(), send: vi.fn() }));
vi.mock("../../../services/emailService", () => ({
  isEmailServiceConfigured: mail.configured,
  sendMfaCodeEmail: mail.send,
}));
// The code mailed earlier, still live in the slot when a new challenge is issued.
const PRIOR_SLOT = { mfaCode: "hashed-earlier-code", mfaCodeExpiry: new Date("2026-11-28T12:05:00Z") };
const credential = vi.hoisted(() => ({ store: vi.fn(), restore: vi.fn() }));
vi.mock("../auth.mfa-credential", () => ({
  storeMfaChallenge: credential.store,
  restoreMfaChallenge: credential.restore,
  consumeMfaCredential: vi.fn(),
}));
vi.mock("../../../services/session-identity", () => ({
  assertCurrentCredential: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../auth", () => ({ hashPassword: vi.fn().mockResolvedValue("hashed-code") }));
vi.mock("../auth.session.service", () => ({ authSessionService: { regenerateSession: vi.fn() } }));
vi.mock("../../../services/AuditService", () => ({ auditService: { log: vi.fn() }, AuditEventType: {} }));
vi.mock("../../../utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

import { authMfaService } from "../auth.mfa.service";

const user = {
  id: "00000000-0000-4000-8000-000000000011", email: "mfa-user@example.invalid", username: "mfa-user",
  fullName: "MFA User", securityGeneration: 0,
} as unknown as User;

function pendingRequest(): Request {
  return { requestId: "r", session: {} } as unknown as Request;
}

describe("AH-11 MFA sign-in code delivery", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mail.configured.mockReturnValue(true);
    credential.store.mockResolvedValue(PRIOR_SLOT);
    credential.restore.mockResolvedValue(undefined);
  });

  it("reports the code as not sent when the mail provider refuses it, and keeps the pending challenge", async () => {
    mail.send.mockResolvedValue(false);
    const req = pendingRequest();

    await expect(authMfaService.beginMfaLogin(user, req, false, "203.0.113.9", "ua")).resolves.toBe(false);
    expect(mail.send).toHaveBeenCalledWith(user.email, expect.stringMatching(/^\d{6}$/), "MFA User");
    expect(req.session.mfaPendingUserId).toBe(user.id);
  });

  it("puts the earlier code and expiry back when the configured provider refuses delivery", async () => {
    mail.send.mockResolvedValue(false);
    const req = pendingRequest();
    req.session.mfaPendingUserId = user.id;

    await expect(authMfaService.beginMfaLogin(user, req, false, "203.0.113.9", "ua")).resolves.toBe(false);
    expect(credential.store).toHaveBeenCalledWith(user, "hashed-code", expect.any(Date), { preserveExisting: false });
    expect(credential.restore).toHaveBeenCalledWith(user, "hashed-code", PRIOR_SLOT);
    expect(mail.send).toHaveBeenCalledTimes(1);
    expect(req.session.mfaPendingUserId).toBe(user.id);
  });

  it("preserves the existing challenge in storage when the mail service becomes unavailable", async () => {
    mail.configured.mockReturnValue(false);
    const req = pendingRequest();
    req.session.mfaPendingUserId = user.id;

    await expect(authMfaService.beginMfaLogin(user, req, false, "203.0.113.9", "ua")).resolves.toBe(false);
    expect(credential.store).toHaveBeenCalledWith(user, "hashed-code", expect.any(Date), { preserveExisting: true });
    expect(credential.restore).not.toHaveBeenCalled();
    expect(mail.send).not.toHaveBeenCalled();
    expect(req.session.mfaPendingUserId).toBe(user.id);
  });

  it("keeps a fresh pending sign-in available for backup login when no mail service is configured", async () => {
    mail.configured.mockReturnValue(false);
    credential.store.mockResolvedValueOnce({ mfaCode: null, mfaCodeExpiry: null });
    const req = pendingRequest();

    await expect(authMfaService.beginMfaLogin(user, req, true, "203.0.113.9", "ua")).resolves.toBe(false);
    expect(credential.store).toHaveBeenCalledWith(user, "hashed-code", expect.any(Date), { preserveExisting: true });
    expect(credential.restore).not.toHaveBeenCalled();
    expect(req.session).toMatchObject({
      mfaPendingUserId: user.id,
      mfaPendingSecurityGeneration: user.securityGeneration,
      mfaPendingRememberMe: true,
    });
    expect(req.session.userId).toBeUndefined();
    expect(mail.send).not.toHaveBeenCalled();
  });

  it("reports the code as sent when the provider accepts it, and leaves the new code in place", async () => {
    mail.send.mockResolvedValue(true);
    await expect(authMfaService.beginMfaLogin(user, pendingRequest(), false, "203.0.113.9", "ua")).resolves.toBe(true);
    expect(credential.restore).not.toHaveBeenCalled();
  });
});
