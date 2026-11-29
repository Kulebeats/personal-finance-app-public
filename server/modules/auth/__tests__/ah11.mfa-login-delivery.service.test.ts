/**
 * AH-11 / R06: the sign-in and resend answers when the MFA code mail fails.
 * See ah11.mfa-login-delivery.test.ts for the delivery result itself.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request } from "express";
import { ServiceUnavailableError } from "../../../core/errors";

const repo = vi.hoisted(() => ({
  findByEmail: vi.fn(), findById: vi.fn(), update: vi.fn(), createLoginHistory: vi.fn(),
  findSessions: vi.fn(), upsertSession: vi.fn(),
}));
const mfa = vi.hoisted(() => ({ beginMfaLogin: vi.fn() }));
vi.mock("../../../repositories/UserRepository", () => ({ userRepository: repo }));
vi.mock("../../../services/session-identity", () => ({
  assertCurrentCredential: vi.fn().mockResolvedValue(undefined),
  registerSessionIdentity: vi.fn(),
  revokeLoginSession: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../auth", () => ({
  verifyPassword: vi.fn().mockResolvedValue(true),
  hashPassword: vi.fn(),
  validatePasswordComplexity: vi.fn().mockReturnValue({ valid: true }),
}));
vi.mock("../auth.device", () => ({
  parseDeviceInfo: vi.fn().mockReturnValue({ deviceName: "test", deviceType: "test", browser: "test", os: "test" }),
  isKnownDeviceSession: vi.fn().mockReturnValue(true),
}));
vi.mock("../auth.mfa.service", () => ({ authMfaService: mfa }));
vi.mock("../../../services/AuditService", () => ({ auditService: { log: vi.fn() }, AuditEventType: {} }));
vi.mock("../../../utils/logger", () => ({ logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
vi.mock("../auth.security.monitor", () => ({
  authSecurityMonitor: {
    checkGeoAnomaly: vi.fn().mockResolvedValue(undefined),
    checkLoginVelocity: vi.fn().mockResolvedValue(undefined),
  },
}));

import { authService } from "../auth.service";

const mfaUser = {
  id: "00000000-0000-4000-8000-000000000012", email: "mfa-user@example.invalid", passwordHash: "hash",
  mfaEnabled: true, emailVerified: true, securityGeneration: 0, mfaGraceEndsAt: new Date(Date.now() + 86_400_000),
};

function request(session: Record<string, unknown> = {}): Request {
  return { ip: "203.0.113.9", headers: {}, sessionID: "delivery-unit-session",
    session: { regenerate: (done: () => void) => done(), cookie: {}, ...session } } as unknown as Request;
}

describe("AH-11 sign-in when the MFA code mail fails", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    repo.findByEmail.mockResolvedValue(mfaUser);
    repo.findById.mockResolvedValue(mfaUser);
    repo.update.mockResolvedValue({});
  });

  it.each([false, true])("sign-in reports codeSent=%s from the delivery", async (codeSent) => {
    mfa.beginMfaLogin.mockResolvedValue(codeSent);
    const result = await authService.login({ email: mfaUser.email, password: "password", rememberMe: false }, request());
    expect(result).toEqual({ requiresMfa: true, maskedEmail: "m******r@example.invalid", codeSent });
  });

  it("a resend that cannot send fails with SERVICE_UNAVAILABLE instead of claiming success", async () => {
    mfa.beginMfaLogin.mockResolvedValue(false);
    const pending = request({ mfaPendingUserId: mfaUser.id, mfaPendingSecurityGeneration: 0 });
    await expect(authService.resendMfaCode(pending)).rejects.toBeInstanceOf(ServiceUnavailableError);
  });

  it("a resend that sends still returns the masked address", async () => {
    mfa.beginMfaLogin.mockResolvedValue(true);
    const pending = request({ mfaPendingUserId: mfaUser.id, mfaPendingSecurityGeneration: 0 });
    await expect(authService.resendMfaCode(pending)).resolves.toEqual({ success: true, maskedEmail: "m******r@example.invalid" });
  });
});
