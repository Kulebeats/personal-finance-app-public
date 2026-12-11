/**
 * Post-backup replay (R19, owner decisions O5/O4/O2 and 10 Dec 2026).
 *
 * Run once on a restored database, after the restore checks and before admission, while the app
 * is held by RESTORE_PENDING=true. It re-applies what the authority log (authorityLog.ts) recorded
 * after the backup time, and signs everyone out:
 * - O5: every session row is deleted. The operator must already have rotated SESSION_SECRET.
 * - Every challenge the restore brought back is voided: pending e-mail changes and their links,
 *   e-mailed two-step codes, unused password-reset links. They predate decisions the restore lost.
 * - O4 and 10 Dec: a user whose password, e-mail address or two-step changed after the backup is
 *   locked until forgot-password (restoreLock.ts), and the lock is written to the security audit.
 * - An account erased after the backup is erased again through the real erasure. An erasure the
 *   log saw start but not commit stays locked and is reported; --erase-unconfirmed applies it.
 *
 * Before admission every step is idempotent: running it twice changes nothing the second time.
 * Never run it after admission: a user who has since reset is locked again.
 */
import * as fs from "node:fs/promises";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { householdMembers, securityAuditLogs, users } from "@shared/schema";
import { db } from "../../db";
import { withTransaction } from "../../utils/withTransaction";
import { eraseAccount } from "../../modules/settings/settings.account-deletion.service";
import { authorityLogPath, parseAuthorityLog, planAuthorityReplay, type AuthorityEnv } from "./authorityLog";
import { isRestorePending } from "./restorePending";
import { RESTORE_LOCK_UNTIL } from "./restoreLock";

export interface ReplayOptions {
  /** When the restored backup's dump STARTED (from its manifest). */
  since: Date;
  /** The operator confirms SESSION_SECRET was rotated before this run (O5). */
  sessionSecretRotated: boolean;
  /** A log file that does not exist is refused unless the operator says no events were ever logged. */
  allowMissingLog?: boolean;
  /** Also erase accounts whose erasure the log saw start but not commit. */
  eraseUnconfirmed?: boolean;
  dryRun?: boolean;
  env?: AuthorityEnv & { readonly RESTORE_PENDING?: string };
}

export interface ErasurePreview { userId: string; householdId: string | null; householdMembers: number }

export interface ReplayReport {
  dryRun: boolean;
  since: string;
  records: number;
  tornLines: number[];
  sessionsDeleted: number;
  challengesVoided: { pendingEmailChanges: number; mfaCodes: number; passwordResetLinks: number };
  locked: string[];
  erased: string[];
  alreadyErased: string[];
  erasureFailures: { userId: string; error: string }[];
  /** Dry run only: what each erasure would do. householdMembers 1 means the household goes too. */
  erasurePreview: ErasurePreview[];
  missingUsers: string[];
  unconfirmedErasureUserIds: string[];
}

export class ReplayRefusedError extends Error {}

async function readLog(file: string | null, allowMissing: boolean): Promise<string> {
  if (!file) throw new ReplayRefusedError("AUTHORITY_LOG_DIR is not set; replay needs the authority log");
  try {
    return await fs.readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissing) return "";
    throw new ReplayRefusedError(`Authority log unreadable (${(error as NodeJS.ErrnoException).code ?? "error"}); replay refused`);
  }
}

function refuseUnlessReady(options: ReplayOptions, env: NonNullable<ReplayOptions["env"]>): void {
  if (!isRestorePending(env)) throw new ReplayRefusedError("RESTORE_PENDING=true is required: replay runs before admission");
  if (!options.sessionSecretRotated) throw new ReplayRefusedError("Rotate SESSION_SECRET first, then confirm it (O5)");
  const since = options.since.getTime();
  if (Number.isNaN(since)) throw new ReplayRefusedError("--since must be the backup time");
  if (since > Date.now()) throw new ReplayRefusedError("--since is in the future; give the backup dump's start time");
}

async function previewErasure(userId: string): Promise<ErasurePreview> {
  const [membership] = await db.select({ householdId: householdMembers.householdId }).from(householdMembers)
    .where(eq(householdMembers.userId, userId)).limit(1);
  if (!membership?.householdId) return { userId, householdId: null, householdMembers: 0 };
  const members = await db.select({ userId: householdMembers.userId }).from(householdMembers)
    .where(eq(householdMembers.householdId, membership.householdId));
  return { userId, householdId: membership.householdId, householdMembers: members.length };
}

export async function replayAuthorityLog(options: ReplayOptions): Promise<ReplayReport> {
  const env = options.env ?? process.env;
  refuseUnlessReady(options, env);

  const { records, tornLines } = parseAuthorityLog(await readLog(authorityLogPath(env), options.allowMissingLog === true));
  const plan = planAuthorityReplay(records, options.since);
  const toErase = options.eraseUnconfirmed ? [...new Set([...plan.eraseUserIds, ...plan.unconfirmedErasureUserIds])] : plan.eraseUserIds;
  const dryRun = options.dryRun === true;
  const report: ReplayReport = {
    dryRun, since: options.since.toISOString(), records: records.length, tornLines, sessionsDeleted: 0,
    challengesVoided: { pendingEmailChanges: 0, mfaCodes: 0, passwordResetLinks: 0 },
    locked: [], erased: [], alreadyErased: [], erasureFailures: [], erasurePreview: [], missingUsers: [],
    unconfirmedErasureUserIds: plan.unconfirmedErasureUserIds,
  };

  const named = [...new Set([...plan.lockUserIds, ...toErase])];
  const known = named.length === 0 ? [] : await db.select({ id: users.id, erasedAt: users.erasedAt, email: users.email })
    .from(users).where(inArray(users.id, named));
  const byId = new Map(known.map((row) => [row.id, row]));
  // A user created after the backup does not exist in the restored database: nothing to re-apply.
  report.missingUsers = named.filter((id) => !byId.has(id));
  const live = (id: string) => byId.has(id) && !byId.get(id)!.erasedAt;

  if (dryRun) {
    report.sessionsDeleted = Number((await db.execute(sql`SELECT count(*)::int AS n FROM "session"`)).rows[0]?.n ?? 0);
    report.locked = plan.lockUserIds.filter(live);
    report.erased = toErase.filter(live);
    report.alreadyErased = toErase.filter((id) => byId.get(id)?.erasedAt);
    report.erasurePreview = await Promise.all(report.erased.map(previewErasure));
    return report;
  }

  await applySignOutAndLocks(plan.lockUserIds, options.since, report);
  for (const userId of toErase) await eraseAgain(userId, byId.get(userId), report);
  return report;
}

async function applySignOutAndLocks(lockUserIds: string[], since: Date, report: ReplayReport): Promise<void> {
  await withTransaction(async (tx) => {
    // O5: nobody stays signed in across a restore. The rotated secret already voids every cookie.
    report.sessionsDeleted = (await tx.execute(sql`DELETE FROM "session"`)).rowCount ?? 0;
    await tx.execute(sql`DELETE FROM user_sessions`);
    report.challengesVoided = {
      pendingEmailChanges: (await tx.execute(sql`UPDATE users SET pending_email = NULL, email_verification_token = NULL,
        email_verification_expiry = NULL WHERE pending_email IS NOT NULL`)).rowCount ?? 0,
      mfaCodes: (await tx.execute(sql`UPDATE users SET mfa_code = NULL, mfa_code_expiry = NULL WHERE mfa_code IS NOT NULL`)).rowCount ?? 0,
      passwordResetLinks: (await tx.execute(sql`UPDATE password_reset_tokens SET used_at = now() WHERE used_at IS NULL`)).rowCount ?? 0,
    };
    if (lockUserIds.length === 0) return;
    const locked = await tx.update(users).set({ lockedUntil: RESTORE_LOCK_UNTIL, updatedAt: new Date() })
      .where(and(inArray(users.id, lockUserIds), isNull(users.erasedAt))).returning({ id: users.id });
    report.locked = locked.map((row) => row.id);
    if (locked.length === 0) return;
    await tx.insert(securityAuditLogs).values(locked.map(({ id }) => ({
      eventType: "ACCOUNT_LOCKED", userId: null, targetUserId: id,
      details: { reason: "restore_replay", backupTime: since.toISOString() },
    })));
  });
}

/** One failed erasure must not stop the others, and the report must still reach the operator. */
async function eraseAgain(userId: string, row: { erasedAt: Date | null; email: string } | undefined, report: ReplayReport): Promise<void> {
  if (!row) return;
  if (row.erasedAt) { report.alreadyErased.push(userId); return; }
  try {
    const [membership] = await db.select({ householdId: householdMembers.householdId }).from(householdMembers)
      .where(eq(householdMembers.userId, userId)).limit(1);
    await eraseAccount({ userId, householdId: membership?.householdId ?? null, userEmail: row.email });
    report.erased.push(userId);
  } catch (error) {
    report.erasureFailures.push({ userId, error: `${(error as Error).name}: ${(error as Error).message}`.slice(0, 200) });
  }
}
