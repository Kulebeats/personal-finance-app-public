/**
 * Post-backup replay (R19, owner decisions O5/O4/O2 and 10 Dec 2026).
 *
 * Run once on a restored database, after the restore checks and before admission, while the app
 * is held by RESTORE_PENDING=true. It re-applies what the authority log (authorityLog.ts) recorded
 * after the backup time, and signs everyone out:
 * - O5: every session row is deleted. The operator must already have rotated SESSION_SECRET.
 *   Every push subscription goes too, as sign-out removes a device's subscription: the restore
 *   would otherwise bring back devices removed after the backup (Codex HOLD 11 Dec). Browsers
 *   register again when their user signs in.
 * - Every challenge the restore brought back is voided: pending e-mail changes and their links,
 *   e-mailed two-step codes, unused password-reset links. They predate decisions the restore lost.
 * - O4: a user whose password or two-step changed after the backup is locked until forgot-password;
 *   a user whose address changed is held for an operator (restoreLock.ts). Each new lock is written
 *   to the security audit.
 * - An account erased after the backup is erased again through the real erasure. An erasure the
 *   log saw start but not commit is held, and the run ends "unresolved" until the operator either
 *   names it with --erase-unconfirmed or releases it (restoreRelease.ts) on trusted evidence.
 * - A hold entry is settled only by an operator release that names that user, that log record and
 *   the decision its kind needs (an ACCOUNT_UNLOCKED restore_release audit row), never by the
 *   account's lock value: a hold replaces an older reset or failed-login lock.
 *
 * A log on this host proves nothing about what it is a copy of: it may be missing, empty, cut short
 * or stale. So the operator names the source's size and SHA-256, measured at the source, and the
 * replay refuses before any change unless the log begins with exactly those bytes. A log that never
 * had an entry is said so explicitly instead.
 *
 * Every write applies only to state not yet applied, so a second run changes nothing: no lock,
 * timestamp or audit row is written again. Never run it after admission: sessions would be lost.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import { z } from "zod";
import { and, eq, inArray, isNull, lt, ne, or, sql } from "drizzle-orm";
import { householdMembers, securityAuditLogs, users } from "@shared/schema";
import { db } from "../../db";
import { withTransaction } from "../../utils/withTransaction";
import { eraseAccount } from "../../modules/settings/settings.account-deletion.service";
import { authorityLogPath, parseAuthorityLog, planAuthorityReplay, type AuthorityEnv } from "./authorityLog";
import { isRestorePending } from "./restorePending";
import { DECISION_FOR, settlementSchema } from "./restoreSettlement";
import { isRestoreHold, isRestoreLock, RESTORE_HOLD_UNTIL, RESTORE_LOCK_UNTIL, RESTORE_RELEASE_REASON } from "./restoreLock";

/** Size and SHA-256 of the authority log, measured at its source once nothing writes there any more. */
export interface AuthorityLogSource { bytes: number; sha256: string }

export interface ReplayOptions {
  /** When the restored backup's dump STARTED (from its manifest). */
  since: Date;
  /** The operator confirms SESSION_SECRET was rotated before this run (O5). */
  sessionSecretRotated: boolean;
  /** Required unless allowMissingLog: what the log here must begin with. */
  logSource?: AuthorityLogSource;
  /** An absent or empty log is refused unless the operator says no events were ever logged. */
  allowMissingLog?: boolean;
  /** Unconfirmed erasures the operator decided, on trusted evidence, to apply. */
  eraseUnconfirmed?: readonly string[];
  dryRun?: boolean;
  env?: AuthorityEnv & { readonly RESTORE_PENDING?: string };
}

export interface ErasurePreview { userId: string; householdId: string | null; householdMembers: number }

/** complete: admit. unresolved: an unconfirmed erasure still waits for the operator. failed: an erasure failed. */
export type ReplayOutcome = "complete" | "unresolved" | "failed";

export interface ReplayReport {
  outcome: ReplayOutcome;
  dryRun: boolean;
  since: string;
  /** The source the log was checked against, and what was appended here since; null when declared never written. */
  logSource: (AuthorityLogSource & { appendedBytes: number }) | null;
  records: number;
  tornLines: number[];
  sessionsDeleted: number;
  pushSubscriptionsRemoved: number;
  challengesVoided: { pendingEmailChanges: number; mfaCodes: number; passwordResetLinks: number };
  /** Newly locked until forgot-password by this run. */
  locked: string[];
  /** Newly held for an operator by this run. */
  held: string[];
  erased: string[];
  alreadyErased: string[];
  erasureFailures: { userId: string; error: string }[];
  /** Dry run only: what each erasure would do. householdMembers 1 means the household goes too. */
  erasurePreview: ErasurePreview[];
  missingUsers: string[];
  unconfirmedErasureUserIds: string[];
  /** Unconfirmed erasures still held and not erased: decide each before admission. */
  unresolvedErasureUserIds: string[];
}

export class ReplayRefusedError extends Error {}

async function readLogBytes(file: string | null, allowMissing: boolean): Promise<Buffer> {
  if (!file) throw new ReplayRefusedError("AUTHORITY_LOG_DIR is not set; replay needs the authority log");
  try {
    return await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && allowMissing) return Buffer.alloc(0);
    throw new ReplayRefusedError(`Authority log unreadable (${(error as NodeJS.ErrnoException).code ?? "error"}); replay refused`);
  }
}

export async function readLog(file: string | null): Promise<string> {
  return (await readLogBytes(file, false)).toString("utf8");
}

/**
 * The log, once shown to be the one the operator measured. Only its beginning is compared: a replay
 * or a release appends here, and a rerun after either must still match.
 */
async function readCheckedLog(options: ReplayOptions, env: AuthorityEnv): Promise<{ text: string; source: ReplayReport["logSource"] }> {
  const { logSource, allowMissingLog = false } = options;
  if (logSource && allowMissingLog) throw new ReplayRefusedError("Give --log-source or --allow-missing-log, not both");
  const bytes = await readLogBytes(authorityLogPath(env), allowMissingLog);
  if (allowMissingLog) {
    if (bytes.length > 0) throw new ReplayRefusedError("The authority log has entries, so --allow-missing-log does not apply; give --log-source");
    return { text: "", source: null };
  }
  if (bytes.length === 0) throw new ReplayRefusedError("The authority log is empty; restore its captured copy, or give --allow-missing-log if nothing was ever logged");
  if (!logSource) throw new ReplayRefusedError("--log-source <bytes>:<sha256>, measured at the log's source, is required");
  if (bytes.length < logSource.bytes) {
    throw new ReplayRefusedError(`The authority log has ${bytes.length} bytes and its source had ${logSource.bytes}: this copy is stale or cut short`);
  }
  const digest = createHash("sha256").update(bytes.subarray(0, logSource.bytes)).digest("hex");
  if (logSource.bytes < 1 || digest !== logSource.sha256.toLowerCase()) throw new ReplayRefusedError("The authority log does not match its source's SHA-256");
  return { text: bytes.toString("utf8"), source: { ...logSource, appendedBytes: bytes.length - logSource.bytes } };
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

  const log = await readCheckedLog(options, env);
  const { records, tornLines } = parseAuthorityLog(log.text);
  const plan = planAuthorityReplay(records, options.since);
  const decided = [...new Set(options.eraseUnconfirmed ?? [])];
  const stray = decided.filter((id) => !plan.unconfirmedErasureUserIds.includes(id));
  if (stray.length > 0) throw new ReplayRefusedError(`--erase-unconfirmed names users the log has no unconfirmed erasure for: ${stray.join(", ")}`);
  const toErase = [...new Set([...plan.eraseUserIds, ...decided])];
  const dryRun = options.dryRun === true;
  const report: ReplayReport = {
    outcome: "complete", dryRun, since: options.since.toISOString(), logSource: log.source, records: records.length, tornLines, sessionsDeleted: 0, pushSubscriptionsRemoved: 0,
    challengesVoided: { pendingEmailChanges: 0, mfaCodes: 0, passwordResetLinks: 0 },
    locked: [], held: [], erased: [], alreadyErased: [], erasureFailures: [], erasurePreview: [], missingUsers: [],
    unconfirmedErasureUserIds: plan.unconfirmedErasureUserIds, unresolvedErasureUserIds: [],
  };

  const settled = await settledHolds(plan.holdUserIds);
  const unresolvedHolds = plan.holds.filter((hold) => !settled.has(`${hold.userId}:${hold.recordId}:${DECISION_FOR[hold.reason]}`));
  const holdIds = [...new Set(unresolvedHolds.map((hold) => hold.userId))];
  // A released hold leaves the ordinary reset lock, which the release already set.
  const lockIds = [...new Set([...plan.lockUserIds, ...plan.holdUserIds.filter((id) => !holdIds.includes(id))])];
  const awaitingDecision = (ids: string[]) => ids.filter((id) =>
    unresolvedHolds.some((hold) => hold.userId === id && hold.reason === "unconfirmed_erasure") && !decided.includes(id));

  const named = [...new Set([...lockIds, ...holdIds, ...toErase])];
  const known = named.length === 0 ? [] : await db.select({ id: users.id, erasedAt: users.erasedAt, email: users.email, lockedUntil: users.lockedUntil })
    .from(users).where(inArray(users.id, named));
  const byId = new Map(known.map((row) => [row.id, row]));
  // A user created after the backup does not exist in the restored database: nothing to re-apply.
  report.missingUsers = named.filter((id) => !byId.has(id));
  const live = (id: string) => byId.has(id) && !byId.get(id)!.erasedAt;

  const unlocked = (id: string) => live(id) && !isRestoreLock(byId.get(id)!.lockedUntil);
  const unheld = (id: string) => live(id) && !isRestoreHold(byId.get(id)!.lockedUntil);

  if (dryRun) {
    report.sessionsDeleted = Number((await db.execute(sql`SELECT count(*)::int AS n FROM "session"`)).rows[0]?.n ?? 0);
    report.pushSubscriptionsRemoved = Number((await db.execute(sql`SELECT count(*)::int AS n FROM user_push_subscriptions`)).rows[0]?.n ?? 0);
    report.held = holdIds.filter(unheld);
    report.locked = lockIds.filter(unlocked);
    report.erased = toErase.filter(live);
    report.alreadyErased = toErase.filter((id) => byId.get(id)?.erasedAt);
    report.erasurePreview = await Promise.all(report.erased.map(previewErasure));
    report.unresolvedErasureUserIds = awaitingDecision(plan.unconfirmedErasureUserIds.filter(live));
    return withOutcome(report);
  }

  await applySignOutAndLocks(holdIds, lockIds, options.since, report);
  for (const userId of toErase) await eraseAgain(userId, byId.get(userId), report);
  report.unresolvedErasureUserIds = awaitingDecision(await liveIds(plan.unconfirmedErasureUserIds));
  return withOutcome(report);
}

const withOutcome = (report: ReplayReport): ReplayReport => ({
  ...report,
  outcome: report.erasureFailures.length > 0 ? "failed" : report.unresolvedErasureUserIds.length > 0 ? "unresolved" : "complete",
});

async function liveIds(ids: string[]): Promise<string[]> {
  if (ids.length === 0) return [];
  const rows = await db.select({ id: users.id }).from(users).where(and(inArray(users.id, ids), isNull(users.erasedAt)));
  return rows.map((row) => row.id);
}

const settlementsSchema = z.array(settlementSchema);

/** "user:record:decision" for every entry an operator release settled (restoreRelease.ts). */
async function settledHolds(userIds: string[]): Promise<Set<string>> {
  if (userIds.length === 0) return new Set();
  const rows = await db.select({ userId: securityAuditLogs.targetUserId, details: securityAuditLogs.details }).from(securityAuditLogs)
    .where(and(inArray(securityAuditLogs.targetUserId, userIds), eq(securityAuditLogs.eventType, "ACCOUNT_UNLOCKED")));
  return new Set(rows.flatMap(({ userId, details }) => {
    if (details?.reason !== RESTORE_RELEASE_REASON) return [];
    const settled = settlementsSchema.safeParse(details.settled);
    return settled.success ? settled.data.map((entry) => `${userId}:${entry.recordId}:${entry.decision}`) : [];
  }));
}

/** Second runs write nothing: a reset lock skips any restore lock; a hold skips only an existing hold. */
const notRestoreLocked = () => or(isNull(users.lockedUntil), lt(users.lockedUntil, RESTORE_HOLD_UNTIL));
const notHeld = () => or(isNull(users.lockedUntil), ne(users.lockedUntil, RESTORE_HOLD_UNTIL));

async function applySignOutAndLocks(holdIds: string[], lockIds: string[], since: Date, report: ReplayReport): Promise<void> {
  await withTransaction(async (tx) => {
    // O5: nobody stays signed in across a restore. The rotated secret already voids every cookie.
    report.sessionsDeleted = (await tx.execute(sql`DELETE FROM "session"`)).rowCount ?? 0;
    await tx.execute(sql`DELETE FROM user_sessions`);
    report.pushSubscriptionsRemoved = (await tx.execute(sql`DELETE FROM user_push_subscriptions`)).rowCount ?? 0;
    report.challengesVoided = {
      pendingEmailChanges: (await tx.execute(sql`UPDATE users SET pending_email = NULL, email_verification_token = NULL,
        email_verification_expiry = NULL WHERE pending_email IS NOT NULL`)).rowCount ?? 0,
      mfaCodes: (await tx.execute(sql`UPDATE users SET mfa_code = NULL, mfa_code_expiry = NULL WHERE mfa_code IS NOT NULL`)).rowCount ?? 0,
      passwordResetLinks: (await tx.execute(sql`UPDATE password_reset_tokens SET used_at = now() WHERE used_at IS NULL`)).rowCount ?? 0,
    };
    // The hold first: a user in both sets gets the stricter lock.
    const apply = async (ids: string[], until: Date, reason: string, unapplied: typeof notHeld): Promise<string[]> => {
      if (ids.length === 0) return [];
      const rows = await tx.update(users).set({ lockedUntil: until, updatedAt: new Date() })
        .where(and(inArray(users.id, ids), isNull(users.erasedAt), unapplied())).returning({ id: users.id });
      if (rows.length > 0) {
        await tx.insert(securityAuditLogs).values(rows.map(({ id }) => ({
          eventType: "ACCOUNT_LOCKED", userId: null, targetUserId: id, details: { reason, backupTime: since.toISOString() },
        })));
      }
      return rows.map((row) => row.id);
    };
    report.held = await apply(holdIds, RESTORE_HOLD_UNTIL, "restore_replay_hold", notHeld);
    report.locked = await apply(lockIds, RESTORE_LOCK_UNTIL, "restore_replay", notRestoreLocked);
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
