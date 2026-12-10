/**
 * Post-backup replay (R19, owner decisions O5/O4/O2, 10 Dec 2026).
 *
 * Run once on a restored database, after the restore checks and before admission, while the app
 * is held by RESTORE_PENDING=true. It re-applies what the authority log (authorityLog.ts) recorded
 * after the backup time, and signs everyone out:
 * - O5: every session row is deleted. The operator must already have rotated SESSION_SECRET.
 * - O4: a user whose password changed after the backup is locked until forgot-password
 *   (restoreLock.ts), because the restored hash may be the leaked one.
 * - An account erased after the backup is erased again through the real erasure.
 *
 * Every step is idempotent: running it twice changes nothing the second time.
 */
import * as fs from "node:fs/promises";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { householdMembers, users } from "@shared/schema";
import { db } from "../../db";
import { withTransaction } from "../../utils/withTransaction";
import { eraseAccount } from "../../modules/settings/settings.account-deletion.service";
import { authorityLogPath, parseAuthorityLog, planAuthorityReplay, type AuthorityEnv } from "./authorityLog";
import { isRestorePending } from "./restorePending";
import { RESTORE_LOCK_UNTIL } from "./restoreLock";

export interface ReplayOptions {
  /** When the restored backup was taken (from its manifest). */
  since: Date;
  /** The operator confirms SESSION_SECRET was rotated before this run (O5). */
  sessionSecretRotated: boolean;
  /** A log file that does not exist is refused unless the operator says no events were ever logged. */
  allowMissingLog?: boolean;
  dryRun?: boolean;
  env?: AuthorityEnv & { readonly RESTORE_PENDING?: string };
}

export interface ReplayReport {
  dryRun: boolean;
  since: string;
  records: number;
  tornTail: boolean;
  sessionsDeleted: number;
  locked: string[];
  erased: string[];
  alreadyErased: string[];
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

export async function replayAuthorityLog(options: ReplayOptions): Promise<ReplayReport> {
  const env = options.env ?? process.env;
  if (!isRestorePending(env)) throw new ReplayRefusedError("RESTORE_PENDING=true is required: replay runs before admission");
  if (!options.sessionSecretRotated) throw new ReplayRefusedError("Rotate SESSION_SECRET first, then confirm it (O5)");
  if (Number.isNaN(options.since.getTime())) throw new ReplayRefusedError("--since must be the backup time");

  const { records, tornTail } = parseAuthorityLog(await readLog(authorityLogPath(env), options.allowMissingLog === true));
  const plan = planAuthorityReplay(records, options.since);
  const dryRun = options.dryRun === true;
  const report: ReplayReport = {
    dryRun, since: options.since.toISOString(), records: records.length, tornTail, sessionsDeleted: 0,
    locked: [], erased: [], alreadyErased: [], missingUsers: [], unconfirmedErasureUserIds: plan.unconfirmedErasureUserIds,
  };

  const named = [...new Set([...plan.lockUserIds, ...plan.eraseUserIds])];
  const known = named.length === 0 ? [] : await db.select({ id: users.id, erasedAt: users.erasedAt, email: users.email })
    .from(users).where(inArray(users.id, named));
  const byId = new Map(known.map((row) => [row.id, row]));
  // A user created after the backup does not exist in the restored database: nothing to re-apply.
  report.missingUsers = named.filter((id) => !byId.has(id));

  if (dryRun) {
    report.sessionsDeleted = Number((await db.execute(sql`SELECT count(*)::int AS n FROM "session"`)).rows[0]?.n ?? 0);
    report.locked = plan.lockUserIds.filter((id) => byId.get(id) && !byId.get(id)!.erasedAt);
    report.erased = plan.eraseUserIds.filter((id) => byId.get(id) && !byId.get(id)!.erasedAt);
    report.alreadyErased = plan.eraseUserIds.filter((id) => byId.get(id)?.erasedAt);
    return report;
  }

  await withTransaction(async (tx) => {
    // O5: nobody stays signed in across a restore. The rotated secret already voids every cookie.
    report.sessionsDeleted = (await tx.execute(sql`DELETE FROM "session"`)).rowCount ?? 0;
    await tx.execute(sql`DELETE FROM user_sessions`);
    if (plan.lockUserIds.length === 0) return;
    const locked = await tx.update(users).set({ lockedUntil: RESTORE_LOCK_UNTIL, updatedAt: new Date() })
      .where(and(inArray(users.id, plan.lockUserIds), isNull(users.erasedAt))).returning({ id: users.id });
    report.locked = locked.map((row) => row.id);
  });

  for (const userId of plan.eraseUserIds) {
    const row = byId.get(userId);
    if (!row) continue;
    if (row.erasedAt) { report.alreadyErased.push(userId); continue; }
    const [membership] = await db.select({ householdId: householdMembers.householdId }).from(householdMembers)
      .where(eq(householdMembers.userId, userId)).limit(1);
    await eraseAccount({ userId, householdId: membership?.householdId ?? null, userEmail: row.email });
    report.erased.push(userId);
  }
  return report;
}
