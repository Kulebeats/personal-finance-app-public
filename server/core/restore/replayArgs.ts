/**
 * Strict flags for the replay command (server/restore-replay.ts). A typo must never turn a dry
 * run into a live one, so any flag not listed here refuses the whole command.
 */
const BOOLEAN_FLAGS = {
  "--confirm-session-secret-rotated": "sessionSecretRotated",
  "--allow-missing-log": "allowMissingLog",
  "--erase-unconfirmed": "eraseUnconfirmed",
  "--dry-run": "dryRun",
} as const;

/** An ISO 8601 instant with an explicit zone (Z or ±hh:mm): a zone-less time would be read in the host's. */
const ZONED_ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

export interface ReplayArgs {
  since: Date;
  sessionSecretRotated: boolean;
  allowMissingLog: boolean;
  eraseUnconfirmed: boolean;
  dryRun: boolean;
}

export function parseReplayArgs(args: readonly string[]): ReplayArgs {
  const parsed: ReplayArgs = { since: new Date(Number.NaN), sessionSecretRotated: false, allowMissingLog: false, eraseUnconfirmed: false, dryRun: false };
  let sinceText: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === "--since") {
      sinceText = args[i + 1];
      i += 1;
    } else if (arg in BOOLEAN_FLAGS) {
      parsed[BOOLEAN_FLAGS[arg as keyof typeof BOOLEAN_FLAGS]] = true;
    } else {
      throw new Error(`Unknown argument ${JSON.stringify(arg)}; nothing was changed`);
    }
  }
  if (!sinceText || !ZONED_ISO.test(sinceText)) {
    throw new Error("--since <backup dump start, ISO 8601 with a zone, e.g. 2026-12-10T07:20:21Z> is required");
  }
  return { ...parsed, since: new Date(sinceText) };
}
