/**
 * Operator command for the R19 restore (core/restore/restoreReplay.ts, restoreRelease.ts). Built
 * to dist/restore-replay.js and run in the app's container on the restored database.
 *
 * Replay, with the app held by RESTORE_PENDING=true and SESSION_SECRET already rotated:
 *   node dist/restore-replay.js --since <dump start, ISO with zone> --confirm-session-secret-rotated
 *     --log-source <bytes>:<sha256 of the authority log at its source>
 *     [--dry-run] [--erase-unconfirmed <userId>]...
 *   (--allow-missing-log replaces --log-source only when no security change was ever logged)
 * Release one held account after checking trusted evidence:
 *   node dist/restore-replay.js --release-user <userId> --mailbox-verified-by <check reference>
 *     [--email <address the user uses now>] [--keep-erasure <recordId>]... [--erasure-evidence <reference>]
 *
 * Prints one JSON report. Exit 0: complete. Exit 2: unresolved, an unconfirmed erasure still waits
 * for the operator; do not admit. Exit 1: refused (nothing changed), failed, or an erasure failed.
 * See docs/runbooks/deploy.md, "Post-backup replay".
 */
import "dotenv/config";
import { pool } from "./db";
import { ReplayRefusedError, replayAuthorityLog } from "./core/restore/restoreReplay";
import { releaseRestoreHold } from "./core/restore/restoreRelease";
import { parseReplayArgs } from "./core/restore/replayArgs";

async function main(args: readonly string[]): Promise<number> {
  try {
    const parsed = parseReplayArgs(args);
    if (parsed.mode === "release") {
      process.stdout.write(`${JSON.stringify(await releaseRestoreHold(parsed), null, 2)}\n`);
      return 0;
    }
    const report = await replayAuthorityLog(parsed);
    // The report always prints; the exit code says whether the operator may admit.
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return { complete: 0, unresolved: 2, failed: 1 }[report.outcome];
  } catch (error) {
    const refused = error instanceof ReplayRefusedError || /damaged|Unknown argument|--since|--log-source|needs a value|on its own/.test(String((error as Error).message));
    process.stderr.write(`${refused ? "Replay refused" : "Replay failed"}: ${(error as Error).message}\n`);
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
