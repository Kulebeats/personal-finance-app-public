/**
 * Operator command for the R19 post-backup replay (core/restore/restoreReplay.ts). Built to
 * dist/restore-replay.js and run in the app's container on the restored database, with the app
 * held by RESTORE_PENDING=true and SESSION_SECRET already rotated:
 *
 *   node dist/restore-replay.js --since <backup time, ISO> --confirm-session-secret-rotated [--dry-run]
 *
 * Prints one JSON report and exits 0; a refusal or failure exits 1 and changes nothing more.
 * See docs/runbooks/deploy.md, "Restore-pending start".
 */
import "dotenv/config";
import { pool } from "./db";
import { ReplayRefusedError, replayAuthorityLog } from "./core/restore/restoreReplay";

function argValue(args: readonly string[], name: string): string | undefined {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

async function main(args: readonly string[]): Promise<number> {
  const since = argValue(args, "--since");
  if (!since) {
    process.stderr.write("--since <backup time, ISO 8601> is required\n");
    return 1;
  }
  try {
    const report = await replayAuthorityLog({
      since: new Date(since),
      sessionSecretRotated: args.includes("--confirm-session-secret-rotated"),
      allowMissingLog: args.includes("--allow-missing-log"),
      dryRun: args.includes("--dry-run"),
    });
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
    return 0;
  } catch (error) {
    const refused = error instanceof ReplayRefusedError || /damaged/.test(String((error as Error).message));
    process.stderr.write(`${refused ? "Replay refused" : "Replay failed"}: ${(error as Error).message}\n`);
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}

main(process.argv.slice(2)).then((code) => { process.exitCode = code; });
