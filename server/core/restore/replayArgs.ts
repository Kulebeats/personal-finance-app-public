/**
 * Strict flags for the restore command (server/restore-replay.ts). A typo must never turn a dry
 * run into a live one, so any flag not listed here refuses the whole command.
 *
 *   replay:  --since <time> --confirm-session-secret-rotated (--log-source <bytes>:<sha256> | --allow-missing-log)
 *            [--dry-run] [--erase-unconfirmed <userId>]...
 *   release: --release-user <userId> --mailbox-verified-by <check reference> [--email <address>]
 *            [--keep-erasure <recordId>]... [--erasure-evidence <reference>]
 */
import type { AuthorityLogSource } from "./restoreReplay";

const REPLAY_FLAGS = {
  "--confirm-session-secret-rotated": "sessionSecretRotated",
  "--allow-missing-log": "allowMissingLog",
  "--dry-run": "dryRun",
} as const;

/** An ISO 8601 instant with an explicit zone (Z or ±hh:mm): a zone-less time would be read in the host's. */
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

/** The size in bytes and the SHA-256 of the authority log at its source, as `stat` and `sha256sum` print them. */
const LOG_SOURCE = /^([1-9]\d{0,14}):([0-9a-f]{64})$/i;

export interface ReplayArgs {
  mode: "replay";
  since: Date;
  sessionSecretRotated: boolean;
  allowMissingLog: boolean;
  logSource?: AuthorityLogSource;
  dryRun: boolean;
  eraseUnconfirmed: string[];
}
export interface ReleaseArgs {
  mode: "release"; userId: string; mailboxVerifiedBy: string; email?: string; keepErasures: string[]; erasureEvidence?: string;
}

function valueAfter(args: readonly string[], i: number, flag: string): string {
  const value = args[i + 1];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} needs a value; nothing was changed`);
  return value;
}

function parseLogSource(value: string): AuthorityLogSource {
  const match = LOG_SOURCE.exec(value);
  if (!match) throw new Error("--log-source needs <bytes>:<sha256> of the log at its source; nothing was changed");
  return { bytes: Number(match[1]), sha256: match[2].toLowerCase() };
}

export function parseReplayArgs(args: readonly string[]): ReplayArgs | ReleaseArgs {
  const replay: ReplayArgs = { mode: "replay", since: new Date(Number.NaN), sessionSecretRotated: false, allowMissingLog: false, dryRun: false, eraseUnconfirmed: [] };
  let sinceText: string | undefined;
  let release: { userId?: string; email?: string; mailboxVerifiedBy?: string; erasureEvidence?: string; keepErasures?: string[] } | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--since") { sinceText = valueAfter(args, i, arg); i += 1; }
    else if (arg === "--log-source") { replay.logSource = parseLogSource(valueAfter(args, i, arg)); i += 1; }
    else if (arg === "--erase-unconfirmed") { replay.eraseUnconfirmed.push(valueAfter(args, i, arg)); i += 1; }
    else if (arg === "--release-user") { release = { ...release, userId: valueAfter(args, i, arg) }; i += 1; }
    else if (arg === "--email") { release = { ...release, email: valueAfter(args, i, arg) }; i += 1; }
    else if (arg === "--mailbox-verified-by") { release = { ...release, mailboxVerifiedBy: valueAfter(args, i, arg) }; i += 1; }
    else if (arg === "--erasure-evidence") { release = { ...release, erasureEvidence: valueAfter(args, i, arg) }; i += 1; }
    else if (arg === "--keep-erasure") { release = { ...release, keepErasures: [...(release?.keepErasures ?? []), valueAfter(args, i, arg)] }; i += 1; }
    else if (arg in REPLAY_FLAGS) replay[REPLAY_FLAGS[arg as keyof typeof REPLAY_FLAGS]] = true;
    else throw new Error(`Unknown argument ${JSON.stringify(arg)}; nothing was changed`);
  }
  if (release) {
    const mixed = sinceText !== undefined || replay.eraseUnconfirmed.length > 0 || replay.logSource !== undefined || Object.values(REPLAY_FLAGS).some((key) => replay[key]);
    if (!release.userId || !release.mailboxVerifiedBy || mixed) {
      throw new Error("--release-user <userId> --mailbox-verified-by <reference> [--email <address>] is used on its own; nothing was changed");
    }
    return {
      mode: "release", userId: release.userId, mailboxVerifiedBy: release.mailboxVerifiedBy, keepErasures: release.keepErasures ?? [],
      ...(release.email ? { email: release.email } : {}), ...(release.erasureEvidence ? { erasureEvidence: release.erasureEvidence } : {}),
    };
  }
  if (!sinceText || !ZONED_ISO.test(sinceText)) {
    throw new Error("--since <backup dump start, ISO 8601 with a zone, e.g. 2026-12-10T07:20:21Z> is required");
  }
  return { ...replay, since: new Date(sinceText) };
}
