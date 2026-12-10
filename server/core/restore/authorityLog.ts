/**
 * Post-backup authority log (R19, owner decisions O2/O4, 10 Dec 2026).
 *
 * A restore brings back the database as it was at the backup. Security facts decided after that
 * moment would be lost with it: a password someone changed because it leaked, an e-mail address or
 * two-step setting they changed, an account its owner erased. This log keeps those facts outside the
 * database, as an append-only file on the host at $AUTHORITY_LOG_DIR/authority-log.jsonl, so the replayer (restoreReplay.ts) can re-apply them
 * before the restored database admits anyone.
 *
 * Each line holds only a record id, the phase, the kind, the user id and the time: no e-mail
 * address and no password material.
 *
 * - `intent` is written and fsynced inside the caller's transaction, before it commits. If it
 *   cannot be written, the call throws and the change rolls back: a security change the log cannot
 *   record is refused rather than made unrecoverable.
 * - `committed` is appended after the commit, best effort. The replayer treats an intent without
 *   a committed line by kind: a password change still locks (harmless if it rolled back), an
 *   erasure is reported to the operator and not applied.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { logger } from "../../utils/logger";

export const AUTHORITY_LOG_FILE = "authority-log.jsonl";
/** Records this long before the backup time still count: host clocks and the backup's own cut drift. */
export const AUTHORITY_CLOCK_MARGIN_MS = 10 * 60 * 1000;

const authorityRecordSchema = z.object({
  v: z.literal(1),
  id: z.string().min(1),
  phase: z.enum(["intent", "committed"]),
  kind: z.enum(["password_changed", "email_changed", "mfa_changed", "account_erased"]),
  userId: z.string().min(1),
  at: z.string().refine((value) => !Number.isNaN(Date.parse(value)), "at must be an ISO time"),
}).strict();

export type AuthorityRecord = z.infer<typeof authorityRecordSchema>;
export type AuthorityKind = AuthorityRecord["kind"];
export type AuthorityEnv = { readonly AUTHORITY_LOG_DIR?: string; readonly [key: string]: unknown };

export function authorityLogPath(env: AuthorityEnv = process.env): string | null {
  const dir = env.AUTHORITY_LOG_DIR;
  return typeof dir === "string" && dir.trim() !== "" ? path.join(dir, AUTHORITY_LOG_FILE) : null;
}

// One writer at a time in this process, so lines never interleave and stay in order.
let writeChain: Promise<unknown> = Promise.resolve();

async function appendLine(file: string, record: AuthorityRecord): Promise<void> {
  const write = writeChain.then(async () => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const handle = await fs.open(file, "a", 0o600);
    try {
      await handle.write(`${JSON.stringify(record)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  });
  writeChain = write.catch(() => undefined);
  return write;
}

const newRecord = (id: string, phase: AuthorityRecord["phase"], kind: AuthorityKind, userId: string): AuthorityRecord =>
  ({ v: 1, id, phase, kind, userId, at: new Date().toISOString() });

/**
 * Call inside the transaction, after its writes and before it commits. Returns the record id to
 * pass to recordAuthorityCommitted, or null when no log is configured (development and tests;
 * validateEnv requires one in production). Throws when the log cannot be written.
 */
export async function recordAuthorityIntent(kind: AuthorityKind, userId: string, env: AuthorityEnv = process.env): Promise<string | null> {
  const file = authorityLogPath(env);
  if (!file) return null;
  const id = randomUUID();
  await appendLine(file, newRecord(id, "intent", kind, userId));
  return id;
}

/** Call after the transaction committed. Never throws: the change is already made. */
export async function recordAuthorityCommitted(
  id: string | null, kind: AuthorityKind, userId: string, env: AuthorityEnv = process.env,
): Promise<void> {
  const file = authorityLogPath(env);
  if (!file || !id) return;
  try {
    await appendLine(file, newRecord(id, "committed", kind, userId));
  } catch (error) {
    logger.error("Authority log: committed record could not be written; replay treats the intent by kind", {
      kind, code: (error as NodeJS.ErrnoException).code,
    });
  }
}

/**
 * Parse the whole log. A final line without its newline is a write a crash cut short: it is
 * dropped and reported. Any other unreadable line means the log is damaged, and replay must stop.
 */
export function parseAuthorityLog(text: string): { records: AuthorityRecord[]; tornTail: boolean } {
  const lines = text.split("\n");
  const tail = lines.pop() ?? "";
  const records = lines.map((line, index) => {
    const parsed = authorityRecordSchema.safeParse(safeJson(line));
    if (!parsed.success) throw new Error(`Authority log is damaged at line ${index + 1}; replay refused`);
    return parsed.data;
  });
  if (tail === "") return { records, tornTail: false };
  const last = authorityRecordSchema.safeParse(safeJson(tail));
  return last.success ? { records: [...records, last.data], tornTail: false } : { records, tornTail: true };
}

function safeJson(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}

/** Changes a restore would silently undo: the user is locked until forgot-password (owner decisions O4 and 10 Dec). */
const LOCKING_KINDS: ReadonlySet<AuthorityKind> = new Set(["password_changed", "email_changed", "mfa_changed"]);

export interface AuthorityReplayPlan {
  /** Users whose password, e-mail address or two-step changed after the backup: locked until forgot-password. */
  lockUserIds: string[];
  /** Users whose erasure committed after the backup: erased again. */
  eraseUserIds: string[];
  /** Erasures with an intent but no committed line: the operator decides. */
  unconfirmedErasureUserIds: string[];
}

export function planAuthorityReplay(records: readonly AuthorityRecord[], since: Date): AuthorityReplayPlan {
  const cutoff = since.getTime() - AUTHORITY_CLOCK_MARGIN_MS;
  const committed = new Set(records.filter((r) => r.phase === "committed").map((r) => r.id));
  const intents = records.filter((r) => r.phase === "intent" && Date.parse(r.at) >= cutoff);
  const unique = (ids: string[]) => [...new Set(ids)];
  const erasures = intents.filter((r) => r.kind === "account_erased");
  return {
    lockUserIds: unique(intents.filter((r) => LOCKING_KINDS.has(r.kind)).map((r) => r.userId)),
    eraseUserIds: unique(erasures.filter((r) => committed.has(r.id)).map((r) => r.userId)),
    unconfirmedErasureUserIds: unique(erasures.filter((r) => !committed.has(r.id)).map((r) => r.userId)),
  };
}

/** Boot check: say clearly now if the log cannot be written, because every password change and erasure would be refused. */
export async function checkAuthorityLogAtBoot(env: AuthorityEnv = process.env): Promise<void> {
  const file = authorityLogPath(env);
  if (!file) return;
  try {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await fs.access(path.dirname(file), fs.constants.W_OK);
  } catch (error) {
    logger.error("Authority log directory is not writable: password changes and account erasure will be refused", {
      code: (error as NodeJS.ErrnoException).code,
    });
  }
}
