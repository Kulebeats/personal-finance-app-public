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
 *   a committed line by kind: a change still locks the user (harmless if it rolled back), and an
 *   erasure also locks the account and is reported for the operator to decide.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { z } from "zod";
import { logger } from "../../utils/logger";
import { ServiceUnavailableError } from "../errors/ServiceUnavailableError";
import { resolveObjectStoreConfiguration } from "../storage/runtime";
import { isRestorePending } from "./restorePending";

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
export type AuthorityEnv = { readonly AUTHORITY_LOG_DIR?: string; readonly RESTORE_PENDING?: string; readonly [key: string]: unknown };

export function authorityLogPath(env: AuthorityEnv = process.env): string | null {
  const dir = env.AUTHORITY_LOG_DIR;
  return typeof dir === "string" && dir.trim() !== "" ? path.join(dir, AUTHORITY_LOG_FILE) : null;
}

const UNAVAILABLE = "Security changes are temporarily unavailable. Please try again later.";

// One writer at a time in this process, so lines never interleave and stay in order.
let writeChain: Promise<unknown> = Promise.resolve();
/**
 * Directories whose entry this process has seen synced. File size proves nothing (a failed first
 * attempt still leaves its line behind), so every process syncs once, and retries until it works.
 */
const syncedDirectories = new Set<string>();

/**
 * Append one line and fsync it. The directory is never created here: a missing directory means
 * the volume is not mounted, and the log must not quietly land on disk that a deploy discards.
 * A line a crash cut short is closed with a newline first, so it cannot swallow this record.
 */
async function appendLine(file: string, record: AuthorityRecord): Promise<void> {
  const write = writeChain.then(async () => {
    const handle = await fs.open(file, "a+", 0o600);
    try {
      const { size } = await handle.stat();
      const last = size > 0 ? (await handle.read(Buffer.alloc(1), 0, 1, size - 1)).buffer.toString("utf8") : "\n";
      const bytes = Buffer.from(`${last === "\n" ? "" : "\n"}${JSON.stringify(record)}\n`, "utf8");
      const { bytesWritten } = await handle.write(bytes, 0, bytes.length);
      if (bytesWritten !== bytes.length) throw Object.assign(new Error("short write"), { code: "ESHORTWRITE" });
      await handle.sync();
      const dir = path.dirname(file);
      if (!syncedDirectories.has(dir)) {
        await syncDirectory(dir);
        syncedDirectories.add(dir);
      }
    } finally {
      await handle.close();
    }
  });
  writeChain = write.catch(() => undefined);
  return write;
}

/**
 * A new file's directory entry is durable only once the directory itself is synced. Windows cannot
 * open a directory for sync, so it is skipped there (development only; production runs on Linux).
 * Anywhere else a failure throws: the first intent is not durable, so the change must not commit.
 */
async function syncDirectory(dir: string): Promise<void> {
  if (process.platform === "win32") return;
  const handle = await fs.open(dir, "r");
  try { await handle.sync(); } finally { await handle.close(); }
}

const newRecord = (id: string, phase: AuthorityRecord["phase"], kind: AuthorityKind, userId: string): AuthorityRecord =>
  ({ v: 1, id, phase, kind, userId, at: new Date().toISOString() });

/**
 * Call inside the transaction, after its writes and before it commits. Returns the record id to
 * pass to recordAuthorityCommitted, or null when no log is configured (development and tests;
 * validateEnv requires one in production). When the log cannot be written it throws a 503, and
 * the change rolls back.
 */
export async function recordAuthorityIntent(kind: AuthorityKind, userId: string, env: AuthorityEnv = process.env): Promise<string | null> {
  const file = authorityLogPath(env);
  if (!file) return null;
  const id = randomUUID();
  try {
    await appendLine(file, newRecord(id, "intent", kind, userId));
  } catch (error) {
    logger.error("Authority log could not be written; the security change is refused", { kind, code: (error as NodeJS.ErrnoException).code });
    throw new ServiceUnavailableError(UNAVAILABLE);
  }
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

export interface ParsedAuthorityLog {
  records: AuthorityRecord[];
  /** Line numbers of writes a crash cut short (not JSON). Such a write never committed: its intent preceded the commit. */
  tornLines: number[];
}

/**
 * Parse the whole log. A line that is not JSON at all is a write a crash cut short: it is skipped
 * and reported. A line that is JSON but not a valid record means the log is damaged or forged,
 * and replay must stop.
 */
export function parseAuthorityLog(text: string): ParsedAuthorityLog {
  const records: AuthorityRecord[] = [];
  const tornLines: number[] = [];
  text.split("\n").forEach((line, index) => {
    if (line === "") return;
    const json = safeJson(line);
    if (json === undefined) { tornLines.push(index + 1); return; }
    const parsed = authorityRecordSchema.safeParse(json);
    if (!parsed.success) throw new Error(`Authority log is damaged at line ${index + 1}; replay refused`);
    records.push(parsed.data);
  });
  return { records, tornLines };
}

function safeJson(line: string): unknown {
  try { return JSON.parse(line); } catch { return undefined; }
}

/** Changes a restore undoes where a reset link to the restored address still proves control: reset lock (O4). */
const RESETTABLE_KINDS: ReadonlySet<AuthorityKind> = new Set(["password_changed", "mfa_changed"]);
/**
 * Changes where it does not: the restored address may be one the user gave up, so its mailbox may
 * belong to someone else. These users are held for an operator (Codex HOLD 11 Dec).
 */
const HELD_KINDS: ReadonlySet<AuthorityKind> = new Set(["email_changed"]);

/** One log entry that holds its user for an operator. A release resolves it by this record id. */
export interface AuthorityHold { userId: string; recordId: string; reason: "email_changed" | "unconfirmed_erasure" }

export interface AuthorityReplayPlan {
  /** Users whose password or two-step changed after the backup: locked until forgot-password. */
  lockUserIds: string[];
  /** Users held for an operator: an address changed after the backup, or an unconfirmed erasure. */
  holdUserIds: string[];
  /** The entries behind each hold, so an operator's release binds to the events it resolved. */
  holds: AuthorityHold[];
  /** Users whose erasure committed after the backup: erased again. */
  eraseUserIds: string[];
  /** Erasures with an intent but no committed line: held; the operator decides from trusted evidence. */
  unconfirmedErasureUserIds: string[];
}

export function planAuthorityReplay(records: readonly AuthorityRecord[], since: Date): AuthorityReplayPlan {
  const cutoff = since.getTime() - AUTHORITY_CLOCK_MARGIN_MS;
  const committed = new Set(records.filter((r) => r.phase === "committed").map((r) => r.id));
  const intents = records.filter((r) => r.phase === "intent" && Date.parse(r.at) >= cutoff);
  const unique = (ids: string[]) => [...new Set(ids)];
  const usersOf = (kinds: ReadonlySet<AuthorityKind>) => unique(intents.filter((r) => kinds.has(r.kind)).map((r) => r.userId));
  const erasures = intents.filter((r) => r.kind === "account_erased");
  const eraseUserIds = unique(erasures.filter((r) => committed.has(r.id)).map((r) => r.userId));
  // The commit may have happened and only its line been lost: keep the account shut until decided.
  const unconfirmed = unique(erasures.filter((r) => !committed.has(r.id)).map((r) => r.userId)).filter((id) => !eraseUserIds.includes(id));
  const holds: AuthorityHold[] = [
    ...intents.filter((r) => HELD_KINDS.has(r.kind)).map((r) => ({ userId: r.userId, recordId: r.id, reason: "email_changed" as const })),
    ...erasures.filter((r) => !committed.has(r.id) && unconfirmed.includes(r.userId))
      .map((r) => ({ userId: r.userId, recordId: r.id, reason: "unconfirmed_erasure" as const })),
  ];
  const holdUserIds = unique(holds.map((hold) => hold.userId));
  return {
    lockUserIds: usersOf(RESETTABLE_KINDS).filter((id) => !holdUserIds.includes(id)),
    holdUserIds,
    holds,
    eraseUserIds,
    unconfirmedErasureUserIds: unconfirmed,
  };
}

/**
 * Why the configured log cannot be used, or null. Shared by the boot check and readiness, so a
 * deploy whose log volume is missing never turns ready. The directory must already exist and be
 * absolute, and must not sit inside uploads or the object store, which an object restore rewinds.
 *
 * On a restored database awaiting the operator (RESTORE_PENDING) the check never creates the file:
 * an empty log made here would stand in for the captured one the replay needs.
 */
export async function authorityLogProblem(env: AuthorityEnv = process.env): Promise<string | null> {
  const file = authorityLogPath(env);
  if (!file) return null;
  const dir = path.dirname(file);
  if (!path.isAbsolute(dir)) return "AUTHORITY_LOG_DIR must be an absolute path";
  const inside = (root: string) => { const rel = path.relative(path.resolve(root), path.resolve(dir)); return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel)); };
  if (inside(path.join(process.cwd(), "uploads"))) return "AUTHORITY_LOG_DIR must not be inside uploads/";
  const store = resolveObjectStoreConfiguration(process.env);
  if (store.driver === "local" && inside(store.root)) return "AUTHORITY_LOG_DIR must not be inside the object store";
  const pending = isRestorePending(env);
  try {
    const handle = await fs.open(file, pending ? "r+" : "a", 0o600);
    await handle.close();
    return null;
  } catch (error) {
    if (pending && (error as NodeJS.ErrnoException).code === "ENOENT") return "The authority log is missing; put its captured copy in AUTHORITY_LOG_DIR before the replay";
    return `AUTHORITY_LOG_DIR is not writable (${(error as NodeJS.ErrnoException).code ?? "error"})`;
  }
}

/** Boot check: say clearly now if the log cannot be written, because every security change would be refused. */
export async function checkAuthorityLogAtBoot(env: AuthorityEnv = process.env): Promise<void> {
  const problem = await authorityLogProblem(env).catch((error: Error) => error.message);
  if (problem) logger.error("Authority log unusable: password, e-mail and two-step changes and erasure will be refused", { problem });
}
