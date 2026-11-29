/**
 * Auth Module MFA Service
 *
 * Handles Multi-Factor Authentication logic.
 * Extracted from auth.service.ts to reduce LOC.
 *
 * @module modules/auth/auth.mfa.service
 */

import crypto from "node:crypto";
import { Request } from "express";
import {
  isEmailServiceConfigured,
  sendMfaCodeEmail,
} from "../../services/emailService";
import { auditService, AuditEventType } from "../../services/AuditService";
import { logger } from "../../utils/logger";
import { InvalidCredentialsError, UnauthorizedError } from "../../core/errors";
import { User } from "@shared/schema";
import { MfaLoginVerifyInput } from "./auth.validation";
import { assertCurrentCredential } from "../../services/session-identity";
import { consumeMfaCredential, restoreMfaChallenge, storeMfaChallenge } from "./auth.mfa-credential";
import { authSessionService } from "./auth.session.service";

/**
 * MFA login code TTL
 */
const MFA_CODE_TTL_MS = 10 * 60 * 1000; // 10 minutes

export const authMfaService = {
  /**
   * Begin MFA login flow by creating a pending MFA session state.
   *
   * The user is NOT authenticated yet. We store the pending user ID
   * and remember-me preference in the session, and store a hashed MFA
   * code with expiry on the user record.
   *
   * AH-11: resolves to whether the code mail was accepted. On false the
   * pending challenge stands (a backup code still completes it, and a resend
   * replaces the code), and the caller must tell the member no code went out.
   * A refused mail also puts back the code it replaced, so a code that reached
   * the member earlier still works. With no mail service no code ever went
   * out, so there is nothing to put back.
   */
  async beginMfaLogin(
    user: User,
    req: Request,
    rememberMe: boolean,
    ipAddress: string,
    userAgent: string,
  ): Promise<boolean> {
    await assertCurrentCredential(user);
    const code = this.generateMfaCode();
    const expiry = new Date(Date.now() + MFA_CODE_TTL_MS);

    // Hash the code before storage
    // SECURITY: mfa_code is now hashed to prevent OTP leakage from database
    const hashedCode = await import("../../auth").then((m) =>
      m.hashPassword(code),
    );

    const previousSlot = await storeMfaChallenge(user, hashedCode, expiry);

    // An authenticated or different pending identity cannot keep its SID when
    // entering this challenge. Ordinary anonymous challenges/resends keep their
    // existing CSRF-bound session until successful MFA completion rotates it.
    if (req.session.userId || (req.session.mfaPendingUserId && req.session.mfaPendingUserId !== user.id)) {
      await authSessionService.regenerateSession(req);
    }

    // Ensure no authenticated session is set yet
    delete req.session.userId;
    req.session.mfaPendingUserId = user.id;
    req.session.mfaPendingSecurityGeneration = user.securityGeneration ?? 0;
    req.session.mfaPendingRememberMe = rememberMe;

    // Send MFA code via email when configured
    const isConfigured = isEmailServiceConfigured();
    const codeSent = isConfigured && await sendMfaCodeEmail(user.email, code, user.fullName || user.username);
    // A refused mail must not cost the member a code that already reached them.
    if (isConfigured && !codeSent) await restoreMfaChallenge(user, hashedCode, previousSlot);
    if (!codeSent) {
      logger.warn("MFA code not sent", {
        userId: user.id.substring(0, 8) + "...",
        reason: isConfigured ? "delivery_failed" : "email_not_configured",
      });
    }

    logger.info("MFA challenge created", {
      requestId: req.requestId,
      userId: user.id.substring(0, 8) + "...",
      ipAddress,
      userAgent,
    });
    return codeSent;
  },

  /**
   * Verify MFA during login using pending-session state.
   *
   * Requires req.session.mfaPendingUserId to be set by beginMfaLogin().
   * Returns details needed to finalize login (which is done by auth.service).
   */
  async verifyMfaLogin(
    data: MfaLoginVerifyInput,
    req: Request,
  ): Promise<{
    user: User;
    rememberMe: boolean;
    ipAddress: string;
    userAgent: string;
  }> {
    const pendingUserId = req.session.mfaPendingUserId;
    if (!pendingUserId) {
      throw new UnauthorizedError("MFA verification session not found");
    }

    const ipAddress = req.ip || req.socket?.remoteAddress || "unknown";
    const userAgent = req.headers["user-agent"] || "unknown";

    let user: User;
    try { ({ user } = await consumeMfaCredential(req, data.code, "login")); }
    catch (error) {
      await auditService.log({
        eventType: AuditEventType.MFA_FAILED,
        userId: pendingUserId,
        ipAddress,
        userAgent,
        details: { reason: error instanceof UnauthorizedError ? "invalid_or_expired_code" : "verification_unavailable" },
      });
      // The pending challenge was found above, so a refused code is a wrong
      // credential, not an expired sign-in: the member can retry or resend.
      if (error instanceof UnauthorizedError) throw new InvalidCredentialsError("Invalid or expired MFA code");
      throw error;
    }

    const rememberMePending = Boolean(req.session.mfaPendingRememberMe);

    // Keep the pending identity until finalizeLogin retires its exact old SID.
    // Session regeneration then drops pending state before setting userId.

    return {
      user,
      rememberMe: rememberMePending,
      ipAddress,
      userAgent,
    };
  },

  /**
   * Generate a 6-digit MFA code using a cryptographically secure RNG.
   */
  generateMfaCode(): string {
    const code = crypto.randomInt(0, 1_000_000);
    return code.toString().padStart(6, "0");
  },

};
