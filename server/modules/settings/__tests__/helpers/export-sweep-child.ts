/**
 * One retention sweep in a FRESH process, for the cross-process fairness witness in
 * completion-r07.export-retention.realdb.integration.test.ts. It carries no state from any earlier sweep, like
 * the next day's scheduler or cron-route process. Inputs (env): STUCK_IDS (comma-separated export ids whose
 * file removal fails with EACCES), BATCH_LIMIT, ROTATION. The database and export directory are the ones the
 * protected test run declared (inherited env). The queue drain is forced to fail, so queued and running exports
 * are left exactly as they are. Prints one `SWEEP_RESULT <json>` line.
 */
import fsPromises from "fs/promises";
import { db, pool } from "../../../../db";
import { sweepPersonalExports } from "../../settings.privacy-export.retention";

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const stuck = (process.env.STUCK_IDS ?? "").split(",").filter(Boolean);
const attempted = new Set<string>();
const realUnlink = fsPromises.unlink.bind(fsPromises);

Object.defineProperty(fsPromises, "unlink", {
  configurable: true,
  writable: true,
  value: async (target: Parameters<typeof realUnlink>[0]) => {
    const id = UUID.exec(String(target))?.[0].toLowerCase();
    if (id) attempted.add(id);
    if (id && stuck.includes(id)) throw Object.assign(new Error("synthetic denied"), { code: "EACCES" });
    return realUnlink(target);
  },
});
Object.defineProperty(db, "execute", {
  configurable: true,
  writable: true,
  value: async () => { throw Object.assign(new TypeError("synthetic drain failure"), { code: "ECONNRESET" }); },
});

async function main(): Promise<void> {
  const summary = await sweepPersonalExports({
    batchLimit: Number(process.env.BATCH_LIMIT), rotation: Number(process.env.ROTATION),
  });
  await pool.end();
  process.stdout.write(`SWEEP_RESULT ${JSON.stringify({ pid: process.pid, summary, attempted: [...attempted].sort() })}\n`);
}

main().then(() => process.exit(0), (error: unknown) => {
  process.stderr.write(`sweep child failed: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
