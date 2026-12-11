/**
 * The operator's way out of a restore hold (restoreLock.ts), after checking trusted evidence out of
 * band. It never opens the account by itself: the hold becomes the ordinary reset lock, so the user
 * still proves control of the mailbox with forgot-password.
 * - An address changed after the backup: confirm who the user is, then pass the address they use
 *   now (--email); reset links go there. Without --email the restored address stays.
 * - An unconfirmed erasure the operator decided NOT to apply: release it the same way. To apply it
 *   instead, name it in the replay's --erase-unconfirmed.
 * The operator must name the out-of-band check of the mailbox that will receive the reset
 * (--mailbox-verified-by: a ticket or call reference, never the address itself). That covers the
 * restored address too when --email is not given.
 * Runs before or after admission. Each release writes ACCOUNT_UNLOCKED (reason restore_release) to
 * the security audit, naming the authority log records it resolves; the replay holds the user
 * again only for records not named there. An address change is itself recorded in the log.
 */
import { z } from "zod";
import { and, eq, isNull, ne } from "drizzle-orm";
import { passwordResetTokens, securityAuditLogs, users } from "@shared/schema";
import { withTransaction } from "../../utils/withTransaction";
import { sameEmail } from "../../repositories/UserRepository";
import {
  authorityLogPath, parseAuthorityLog, planAuthorityReplay, recordAuthorityCommitted, recordAuthorityIntent, type AuthorityEnv,
} from "./authorityLog";
import { isRestoreHold, RESTORE_LOCK_UNTIL, RESTORE_RELEASE_REASON } from "./restoreLock";
import { readLog, ReplayRefusedError } from "./restoreReplay";

const addressSchema = z.string().trim().email().max(254);
const verifiedBySchema = z.string().trim().min(3).max(120).refine((value) => !value.includes("@"), "a reference, not an address");

export interface ReleaseOptions { userId: string; email?: string; mailboxVerifiedBy: string; env?: AuthorityEnv }
export interface ReleaseReport { released: string; addressChanged: boolean; resolvedRecords: number }

/** Every hold-causing log record for this user, whenever written: the release resolves them all. */
async function holdRecordIds(userId: string, env: AuthorityEnv): Promise<string[]> {
  const { records } = parseAuthorityLog(await readLog(authorityLogPath(env), true));
  return planAuthorityReplay(records, new Date(0)).holds.filter((hold) => hold.userId === userId).map((hold) => hold.recordId);
}

export async function releaseRestoreHold(options: ReleaseOptions): Promise<ReleaseReport> {
  const env = options.env ?? process.env;
  const parsed = options.email === undefined ? undefined : addressSchema.safeParse(options.email);
  if (parsed && !parsed.success) throw new ReplayRefusedError("--email is not a valid address");
  const verifiedBy = verifiedBySchema.safeParse(options.mailboxVerifiedBy);
  if (!verifiedBy.success) throw new ReplayRefusedError("--mailbox-verified-by needs the reference of the out-of-band mailbox check");
  const address = parsed?.data;
  const resolves = await holdRecordIds(options.userId, env);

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
    // The release's own address change is logged too, and resolved by this same release.
    const id = address ? await recordAuthorityIntent("email_changed", user.id, env) : null;
    await tx.insert(securityAuditLogs).values({
      eventType: "ACCOUNT_UNLOCKED", userId: null, targetUserId: user.id,
      details: {
        reason: RESTORE_RELEASE_REASON, addressChanged: Boolean(address), mailboxVerifiedBy: verifiedBy.data,
        resolves: id ? [...resolves, id] : resolves,
      },
    });
    return id;
  });
  if (address) await recordAuthorityCommitted(intent, "email_changed", options.userId, env);
  return { released: options.userId, addressChanged: Boolean(address), resolvedRecords: resolves.length };
}
