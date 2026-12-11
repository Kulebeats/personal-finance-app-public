/**
 * The operator's way out of a restore hold (restoreLock.ts), after checking trusted evidence out of
 * band. It never opens the account by itself: the hold becomes the ordinary reset lock, so the user
 * still proves control of the mailbox with forgot-password.
 * - An address changed after the backup: confirm who the user is, then pass the address they use
 *   now (--email); reset links go there. Without --email the restored address stays.
 * - An unconfirmed erasure the operator decided NOT to apply: release it the same way. To apply it
 *   instead, name it in the replay's --erase-unconfirmed.
 * Runs before or after admission. Each release writes ACCOUNT_UNLOCKED (reason restore_release) to
 * the security audit, and an address change is itself recorded in the authority log.
 */
import { z } from "zod";
import { and, eq, isNull, ne } from "drizzle-orm";
import { passwordResetTokens, securityAuditLogs, users } from "@shared/schema";
import { withTransaction } from "../../utils/withTransaction";
import { sameEmail } from "../../repositories/UserRepository";
import { recordAuthorityCommitted, recordAuthorityIntent, type AuthorityEnv } from "./authorityLog";
import { isRestoreHold, RESTORE_LOCK_UNTIL } from "./restoreLock";
import { ReplayRefusedError } from "./restoreReplay";

const addressSchema = z.string().trim().email().max(254);

export interface ReleaseOptions { userId: string; email?: string; env?: AuthorityEnv }
export interface ReleaseReport { released: string; addressChanged: boolean }

export async function releaseRestoreHold(options: ReleaseOptions): Promise<ReleaseReport> {
  const env = options.env ?? process.env;
  const parsed = options.email === undefined ? undefined : addressSchema.safeParse(options.email);
  if (parsed && !parsed.success) throw new ReplayRefusedError("--email is not a valid address");
  const address = parsed?.data;

  const intent = await withTransaction(async (tx) => {
    const [user] = await tx.select({ id: users.id, erasedAt: users.erasedAt, lockedUntil: users.lockedUntil })
      .from(users).where(eq(users.id, options.userId)).for("update").limit(1);
    if (!user || user.erasedAt) throw new ReplayRefusedError("No live account with that id");
    if (!isRestoreHold(user.lockedUntil)) throw new ReplayRefusedError("That account is not held by a restore");
    if (address) {
      const [taken] = await tx.select({ id: users.id }).from(users).where(and(sameEmail(address), ne(users.id, user.id))).limit(1);
      if (taken) throw new ReplayRefusedError("Another account already uses that address");
    }
    await tx.update(users).set({
      lockedUntil: RESTORE_LOCK_UNTIL, updatedAt: new Date(),
      ...(address ? { email: address, emailVerified: true, pendingEmail: null, emailVerificationToken: null, emailVerificationExpiry: null } : {}),
    }).where(eq(users.id, user.id));
    await tx.update(passwordResetTokens).set({ usedAt: new Date() })
      .where(and(eq(passwordResetTokens.userId, user.id), isNull(passwordResetTokens.usedAt)));
    await tx.insert(securityAuditLogs).values({
      eventType: "ACCOUNT_UNLOCKED", userId: null, targetUserId: user.id,
      details: { reason: "restore_release", addressChanged: Boolean(address) },
    });
    return address ? recordAuthorityIntent("email_changed", user.id, env) : null;
  });
  if (address) await recordAuthorityCommitted(intent, "email_changed", options.userId, env);
  return { released: options.userId, addressChanged: Boolean(address) };
}
