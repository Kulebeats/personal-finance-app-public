/**
 * AH-08 / R07.1: the orphan-file sweep never deletes bytes a live claim owns.
 * The sweep decides a file is an orphan from a snapshot (the listing and the
 * ready rows), then removes it by export id. Between the two, a replacement
 * claim (here on "another instance": this test publishes by hand, under the
 * writer's row lock) can stage and publish bytes for the same id. The removal
 * must therefore recheck eligibility and clean up under the export row's lock,
 * and leave a running or queued export's files alone. Real Postgres, with an
 * independent read-back of the published bytes against the row's checksum.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createHash, randomUUID } from "node:crypto";
import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { eq } from "drizzle-orm";
import { db, pool } from "../../../db";
import { auditLogs, dataExports, householdMembers, households, users } from "@shared/schema";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";

const gate = vi.hoisted(() => {
  let armed = false;
  let enter = () => undefined as void;
  let release = () => undefined as void;
  let entered = Promise.resolve();
  let released = Promise.resolve();
  const listed: string[][] = [];
  return {
    listed,
    arm() {
      armed = true;
      listed.length = 0;
      entered = new Promise<void>(resolve => { enter = resolve; });
      released = new Promise<void>(resolve => { release = resolve; });
    },
    async pass() { if (!armed) return; armed = false; enter(); await released; },
    entered: () => entered,
    release: () => release(),
  };
});
vi.mock("../settings.privacy-export.files", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../settings.privacy-export.files")>();
  return {
    ...actual,
    // The sweep's snapshot: paused right after it lists, so a publication can land before it decides.
    listPersonalExportFiles: async () => {
      const files = await actual.listPersonalExportFiles();
      gate.listed.push(files.map(file => file.exportId));
      await gate.pass();
      return files;
    },
  };
});

import {
  personalExportRoot, publishStagedPersonalExportFile, removePersonalExportFile, stagePersonalExportFile,
} from "../settings.privacy-export.files";
import { claimNextPersonalExport, setPersonalExportAutoStart } from "../settings.privacy-export.jobs";
import { sweepPersonalExports } from "../settings.privacy-export.retention";
import { requestPersonalExport } from "../settings.privacy-export.service";

const originalDir = process.env.PERSONAL_EXPORT_DIR;
const AGED_MS = 3 * 24 * 60 * 60 * 1000;
const LOCK_WAIT_MS = 15_000;
const userIds: string[] = [];
const householdIds: string[] = [];
const exportIds: string[] = [];
let scratch: string;

async function owner(): Promise<{ id: string; householdId: string }> {
  const id = randomUUID();
  const householdId = randomUUID();
  await db.insert(households).values({ id: householdId, name: "Synthetic retention race", currency: "ZMW" });
  await db.insert(users).values({
    id, email: `retention-race-${id}@example.invalid`, username: `retention-race-${id}`,
    passwordHash: await hashPassword("SyntheticRetentionRace123!"), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId: id, householdId, role: "owner" });
  userIds.push(id);
  householdIds.push(householdId);
  return { id, householdId };
}

async function queued(): Promise<string> {
  const who = await owner();
  const item = await requestPersonalExport({ userId: who.id, householdId: who.householdId });
  exportIds.push(item.id);
  return item.id;
}

const finalPath = (id: string) => path.join(personalExportRoot(), `${id}.zip`);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const exists = (file: string) => fs.stat(file).then(() => true, () => false);
const readRow = async (id: string) => (await db.select().from(dataExports).where(eq(dataExports.id, id)))[0];

/** Wait until some session is blocked by this fixture's lock holder; throw if none ever is. */
async function waitForSessionBlockedBy(blockerPid: number): Promise<void> {
  const deadline = Date.now() + LOCK_WAIT_MS;
  while (Date.now() < deadline) {
    const { rows } = await pool.query(
      "SELECT count(*)::int AS blocked FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [blockerPid]);
    if (rows[0].blocked > 0) return;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error("no session was ever blocked by the publication: the sweep never reached its locked decision");
}

async function writeAged(file: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, content);
  const old = new Date(Date.now() - AGED_MS);
  await fs.utimes(file, old, old);
}

describe("AH-08 orphan sweep versus a replacement claim", () => {
  beforeAll(async () => {
    setPersonalExportAutoStart(false);
    await getTestApp();
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-retention-race-"));
    process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  }, 60000);

  afterAll(async () => {
    gate.release();
    if (originalDir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
    else process.env.PERSONAL_EXPORT_DIR = originalDir;
    for (const id of exportIds) await removePersonalExportFile(id).catch(() => undefined);
    for (const id of userIds) await db.delete(auditLogs).where(eq(auditLogs.userId, id));
    for (const id of userIds) await db.delete(dataExports).where(eq(dataExports.userId, id));
    for (const id of householdIds) await db.delete(householdMembers).where(eq(householdMembers.householdId, id));
    for (const id of householdIds) await db.delete(households).where(eq(households.id, id));
    for (const id of userIds) await db.delete(users).where(eq(users.id, id));
    await fs.rm(scratch, { recursive: true, force: true });
  });

  it("makes the sweep decide under the export row's lock, so a publication in flight is never raced", async () => {
    const id = await queued();
    // An interrupted earlier claim left an aged file; a replacement claim now owns the export.
    await writeAged(finalPath(id), "aged bytes left by an interrupted claim");
    const claim = (await claimNextPersonalExport())!;
    expect(claim.id).toBe(id);
    const fresh = Buffer.from("bytes the replacement claim publishes");

    gate.arm();
    const sweeping = sweepPersonalExports();
    const holder = await pool.connect();
    let isHolding = false;
    let summary: Awaited<ReturnType<typeof sweepPersonalExports>> | undefined;
    try {
      // Positive evidence 1: this exact export was in the sweep's snapshot of aged files.
      await Promise.race([gate.entered(), new Promise((_, reject) => setTimeout(() => reject(new Error("the sweep never listed")), LOCK_WAIT_MS))]);
      expect(gate.listed.flat()).toContain(id);

      await holder.query("BEGIN");
      isHolding = true;
      const { rows: [{ pid }] } = await holder.query("SELECT pg_backend_pid() AS pid");
      await holder.query("SELECT 1 FROM data_exports WHERE id = $1 FOR UPDATE", [id]);
      await stagePersonalExportFile(id, claim.token, fresh);
      await publishStagedPersonalExportFile(id, claim.token, "zip");
      await holder.query(
        "UPDATE data_exports SET status = 'ready', parameters = parameters || $2::jsonb WHERE id = $1",
        [id, JSON.stringify({ kind: "personal_data", householdId: null, sha256: sha256(fresh), sizeBytes: fresh.length, sections: {}, claimToken: claim.token })]);

      gate.release();
      // Positive evidence 2: the sweep reached the locked eligibility decision for this row, and waits on the
      // publication (the holder locks only this export's row, so a session blocked by it is that decision).
      await waitForSessionBlockedBy(pid);
      await holder.query("COMMIT");
      isHolding = false;
      summary = await sweeping;
    } finally {
      if (isHolding) await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      gate.release();
      // Drain on every exit path, but do not hide a failure of the sweep itself.
      await sweeping.catch(() => undefined);
    }

    // The sweep settled cleanly, and the bytes on disk are the replacement's, matching the committed checksum.
    expect(summary?.failed).toBe(0);
    const row = await readRow(id);
    expect(row.status).toBe("ready");
    const onDisk = await fs.readFile(finalPath(id));
    expect(sha256(onDisk)).toBe((row.parameters as { sha256: string }).sha256);
    expect(onDisk).toEqual(fresh);
  });

  it("leaves a running export's staged bytes and aged leftovers alone", async () => {
    const id = await queued();
    const claim = (await claimNextPersonalExport())!;
    await stagePersonalExportFile(id, claim.token, Buffer.from("staged by the live claim"));
    const staged = path.join(personalExportRoot(), `${id}.${claim.token}.part`);
    const old = new Date(Date.now() - AGED_MS);
    await fs.utimes(staged, old, old);

    await sweepPersonalExports();

    expect(await exists(staged)).toBe(true);
  });

  it("still removes aged files of a failed export and of an export with no row", async () => {
    const failedId = await queued();
    await pool.query("UPDATE data_exports SET status = 'failed' WHERE id = $1", [failedId]);
    await writeAged(finalPath(failedId), "left by a failed export");
    const rowless = randomUUID();
    await writeAged(finalPath(rowless), "left by an erased export");

    await sweepPersonalExports();

    expect(await exists(finalPath(failedId))).toBe(false);
    expect(await exists(finalPath(rowless))).toBe(false);
  });
});
