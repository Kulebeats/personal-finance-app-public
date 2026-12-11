/**
 * Operator command for the R19 post-backup replay (core/restore/restoreReplay.ts). Built to
 * dist/restore-replay.js and run in the app's container on the restored database, with the app
 * held by RESTORE_PENDING=true and SESSION_SECRET already rotated:
 *
 *   node dist/restore-replay.js --since <dump start, ISO with zone> --confirm-session-secret-rotated
 *     [--dry-run] [--erase-unconfirmed] [--allow-missing-log]
 *
 * Prints one JSON report. Exits 1 on a refusal (nothing changed), a failure, or any failed erasure.
 * See docs/runbooks/deploy.md, "Restore-pending start".
 */
import "dotenv/config";
import { pool } from "./db";
import { ReplayRefusedError, replayAuthorityLog } from "./core/restore/restoreReplay";
import { parseReplayArgs } from "./core/restore/replayArgs";

async function main(args: readonly string[]): Promise<number> {
  try {
    const report = await replayAuthorityLog(parseReplayArgs(args));
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    // The report always prints; a failed erasure still makes the command fail.
    return report.erasureFailures.length === 0 ? 0 : 1;
  } catch (error) {
    const refused = error instanceof ReplayRefusedError || /damaged|Unknown argument|--since/.test(String((error as Error).message));
    process.stderr.write(`${refused ? "Replay refused" : "Replay failed"}: ${(error as Error).message}\n`);
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
