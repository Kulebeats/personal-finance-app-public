/**
 * One retention sweep in a FRESH process, for the cross-process fairness witness in
 * completion-r07.export-retention.realdb.integration.test.ts. It carries no state from any earlier sweep, like
 * the next day's scheduler or cron-route process.
 *
 * Start it only through the protected entry point (`server/testing/run-script.ts`, which installs the network
 * and Postgres guards and verifies the database marker) with the protected test environment inherited. It
 * refuses to start otherwise, BEFORE anything that loads `.env` or opens a pool is imported: run by hand it
 * would otherwise sweep, and delete files for, whatever database `.env` names.
 *
 * Inputs (env): STUCK_IDS (comma-separated export ids whose file removal fails with EACCES), BATCH_LIMIT,
 * ROTATION (both required). The queue drain is forced to fail, so queued and running exports are left exactly
 * as they are. Prints one `SWEEP_RESULT <json>` line.
 */
import fsPromises from "fs/promises";
import { resolveTestDatabaseUrl } from "../../../../testing/test-target.mjs";

function refuseOutsideProtectedTestRun(): void {
  try {
    if (process.env.PFA_TEST_MODE !== "database") throw new Error("PFA_TEST_MODE must be \"database\"");
    // Throws unless TEST_DATABASE_URL names a declared disposable test database (never finance_app).
    if (process.env.DATABASE_URL !== resolveTestDatabaseUrl(process.env)) throw new Error("DATABASE_URL is not the declared test database");
  } catch (error) {
    process.stderr.write(`export-sweep-child refuses to run outside a protected database test run: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(2);
  }
}

const requiredInteger = (name: string): number => {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === "") throw new Error(`${name} is required`);
  return Number(raw);
};

refuseOutsideProtectedTestRun();
const { db, pool } = await import("../../../../db");
const { sweepPersonalExports } = await import("../../settings.privacy-export.retention");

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
  const summary = await sweepPersonalExports({ batchLimit: requiredInteger("BATCH_LIMIT"), rotation: requiredInteger("ROTATION") });
  await pool.end();
  process.stdout.write(`SWEEP_RESULT ${JSON.stringify({ pid: process.pid, summary, attempted: [...attempted].sort() })}\n`);
}

main().then(() => process.exit(0), (error: unknown) => {
  process.stderr.write(`sweep child failed: ${error instanceof Error ? error.stack : String(error)}\n`);
  process.exit(1);
});
