/**
 * The operator's way out of a restore hold (restoreLock.ts), after checking trusted evidence out of
 * band. It never opens the account by itself: the hold becomes the ordinary reset lock, so the user
 * still proves control of the mailbox with forgot-password.
 *
 * Two separate facts, each recorded per authority log entry it settles (Codex HOLD 11 Dec):
 * - Mailbox: --mailbox-verified-by names the out-of-band check that the user controls the mailbox
 *   the reset will reach (a ticket or call reference, never the address). It settles address-change
 *   entries. Without --email that mailbox is the restored address; with --email it is the checked
 *   address the operator sets, itself logged as an address change and settled by this release.
 * - Erasure: an erasure the log saw start but not commit is settled only by naming its record id
 *   in --keep-erasure, with --erasure-evidence for the decision that it did not commit. To apply it
 *   instead, name it in the replay's --erase-unconfirmed.
 * The release refuses, changing nothing, when the log is missing, holds no entry for the user, or
 * any held entry would stay unsettled. It writes ACCOUNT_UNLOCKED (reason restore_release) listing
 * each settled entry with its decision; the replay matches them by user and record id.
 */
import { z } from "zod";
import { and, eq, isNull, ne } from "drizzle-orm";
import { passwordResetTokens, securityAuditLogs, users } from "@shared/schema";
import { withTransaction } from "../../utils/withTransaction";
import { sameEmail } from "../../repositories/UserRepository";
import {
  authorityLogPath, parseAuthorityLog, planAuthorityReplay, recordAuthorityCommitted, recordAuthorityIntent,
  type AuthorityEnv,
} from "./authorityLog";
import { DECISION_FOR, type Settlement } from "./restoreSettlement";
import { isRestoreHold, RESTORE_LOCK_UNTIL, RESTORE_RELEASE_REASON } from "./restoreLock";
import { readLog, ReplayRefusedError } from "./restoreReplay";

const addressSchema = z.string().trim().email().max(254);
const referenceSchema = z.string().trim().min(3).max(120).refine((value) => !value.includes("@"), "a reference, not an address");


export interface ReleaseOptions {
  userId: string;
  mailboxVerifiedBy: string;
  email?: string;
  /** Unconfirmed erasure record ids the operator decided did not commit. */
  keepErasures?: readonly string[];
  erasureEvidence?: string;
  env?: AuthorityEnv;
}
export interface ReleaseReport { released: string; addressChanged: boolean; settled: number }

function parseOptions(options: ReleaseOptions) {
  const email = options.email === undefined ? undefined : addressSchema.safeParse(options.email);
  if (email && !email.success) throw new ReplayRefusedError("--email is not a valid address");
  const mailbox = referenceSchema.safeParse(options.mailboxVerifiedBy);
  if (!mailbox.success) throw new ReplayRefusedError("--mailbox-verified-by needs the reference of the out-of-band mailbox check");
  const keep = [...new Set(options.keepErasures ?? [])];
  const erasureEvidence = keep.length === 0 ? undefined : referenceSchema.safeParse(options.erasureEvidence ?? "");
  if (erasureEvidence && !erasureEvidence.success) throw new ReplayRefusedError("--keep-erasure needs --erasure-evidence <reference>");
  return { address: email?.data, mailbox: mailbox.data, keep, erasureEvidence: erasureEvidence?.data };
}

/** Settle every held entry for this user from the log, or refuse. Nothing is inferred. */
async function settle(userId: string, keep: string[], mailbox: string, erasureEvidence: string | undefined, env: AuthorityEnv) {
  const { records } = parseAuthorityLog(await readLog(authorityLogPath(env), false));
  const holds = planAuthorityReplay(records, new Date(0)).holds.filter((hold) => hold.userId === userId);
  if (holds.length === 0) throw new ReplayRefusedError("The authority log holds no entry that holds this account");
  const erasureIds = holds.filter((hold) => hold.reason === "unconfirmed_erasure").map((hold) => hold.recordId);
  const stray = keep.filter((id) => !erasureIds.includes(id));
  if (stray.length > 0) throw new ReplayRefusedError(`--keep-erasure names no unconfirmed erasure of this account: ${stray.join(", ")}`);
  const unsettled = erasureIds.filter((id) => !keep.includes(id));
  if (unsettled.length > 0) {
    throw new ReplayRefusedError(`Unconfirmed erasure still undecided: ${unsettled.join(", ")}. Keep it (--keep-erasure) or erase it (replay --erase-unconfirmed)`);
  }
  return holds.map((hold): Settlement => ({
    recordId: hold.recordId, reason: hold.reason, decision: DECISION_FOR[hold.reason],
    evidence: hold.reason === "email_changed" ? mailbox : erasureEvidence!,
  }));
}

export async function releaseRestoreHold(options: ReleaseOptions): Promise<ReleaseReport> {
  const env = options.env ?? process.env;
  const { address, mailbox, keep, erasureEvidence } = parseOptions(options);
  const settled = await settle(options.userId, keep, mailbox, erasureEvidence, env);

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
    // The release's own address change is logged too, and settled by this same mailbox check.
    const id = address ? await recordAuthorityIntent("email_changed", user.id, env) : null;
    const own: Settlement[] = id ? [{ recordId: id, reason: "email_changed", decision: "mailbox_verified", evidence: mailbox }] : [];
    await tx.insert(securityAuditLogs).values({
      eventType: "ACCOUNT_UNLOCKED", userId: null, targetUserId: user.id,
      details: { reason: RESTORE_RELEASE_REASON, addressChanged: Boolean(address), settled: [...settled, ...own] },
    });
    return id;
  });
  if (address) await recordAuthorityCommitted(intent, "email_changed", options.userId, env);
  return { released: options.userId, addressChanged: Boolean(address), settled: settled.length };
}
