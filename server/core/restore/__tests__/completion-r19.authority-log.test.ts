/**
 * R19 post-backup authority log: the append-only record, on the host and outside the database,
 * of security facts a restore would otherwise lose. Pure file behaviour, no database.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  AUTHORITY_LOG_FILE,
  parseAuthorityLog,
  planAuthorityReplay,
  recordAuthorityCommitted,
  recordAuthorityIntent,
  type AuthorityRecord,
} from "../authorityLog";

let dir: string;
const env = () => ({ AUTHORITY_LOG_DIR: dir });
const readLog = () => fs.readFile(path.join(dir, AUTHORITY_LOG_FILE), "utf8");
const USER = "6f1c1d1e-0000-4000-8000-000000000001";

beforeEach(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-authority-")); });
afterEach(async () => { await fs.rm(dir, { recursive: true, force: true }); });

describe("recording", () => {
  it("appends an intent and a committed line holding only ids, kind and time", async () => {
    const id = await recordAuthorityIntent("password_changed", USER, env());
    await recordAuthorityCommitted(id, "password_changed", USER, env());

    const lines = (await readLog()).trim().split("\n").map((line) => JSON.parse(line) as AuthorityRecord);
    expect(lines).toHaveLength(2);
    expect(lines.map((line) => line.phase)).toEqual(["intent", "committed"]);
    for (const line of lines) {
      expect(Object.keys(line).sort()).toEqual(["at", "id", "kind", "phase", "userId", "v"]);
      expect(line).toMatchObject({ v: 1, id, kind: "password_changed", userId: USER });
      expect(Number.isNaN(Date.parse(line.at))).toBe(false);
    }
  });

  it("does nothing when no log directory is configured", async () => {
    expect(await recordAuthorityIntent("password_changed", USER, {})).toBeNull();
    await recordAuthorityCommitted(null, "password_changed", USER, {});
  });

  it("throws on an unwritable log, so the caller's transaction rolls back", async () => {
    const blocked = path.join(dir, "not-a-directory");
    await fs.writeFile(blocked, "x");
    await expect(recordAuthorityIntent("account_erased", USER, { AUTHORITY_LOG_DIR: blocked })).rejects.toThrow();
  });

  it("never throws for a committed line it cannot write", async () => {
    const blocked = path.join(dir, "not-a-directory");
    await fs.writeFile(blocked, "x");
    await expect(recordAuthorityCommitted("id", "account_erased", USER, { AUTHORITY_LOG_DIR: blocked })).resolves.toBeUndefined();
  });

  it("keeps every line whole under concurrent writers", async () => {
    await Promise.all(Array.from({ length: 50 }, () => recordAuthorityIntent("password_changed", USER, env())));
    expect(parseAuthorityLog(await readLog()).records).toHaveLength(50);
  });
});

describe("parsing", () => {
  const line = (record: Partial<AuthorityRecord>) => JSON.stringify({
    v: 1, id: "a", phase: "intent", kind: "password_changed", userId: USER, at: "2026-12-10T08:00:00.000Z", ...record,
  });

  it("tolerates a torn final line from a crash mid-write", () => {
    const parsed = parseAuthorityLog(`${line({})}\n{"v":1,"id":"b","pha`);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.tornTail).toBe(true);
  });

  it("refuses a malformed line that is not the last", () => {
    expect(() => parseAuthorityLog(`not json\n${line({})}\n`)).toThrow(/line 1/);
    expect(() => parseAuthorityLog(`${line({ kind: "role_changed" as never })}\n${line({})}\n`)).toThrow(/line 1/);
  });
});

describe("replay plan", () => {
  const since = new Date("2026-12-10T08:00:00.000Z");
  const rec = (record: Partial<AuthorityRecord>): AuthorityRecord => ({
    v: 1, id: "x", phase: "intent", kind: "password_changed", userId: USER, at: "2026-12-10T09:00:00.000Z", ...record,
  });

  it("locks every user whose password changed after the backup, committed or not", () => {
    const plan = planAuthorityReplay([
      rec({ id: "p1", userId: "u-committed" }), rec({ id: "p1", userId: "u-committed", phase: "committed" }),
      rec({ id: "p2", userId: "u-intent-only" }),
      rec({ id: "p3", userId: "u-before-backup", at: "2026-12-09T09:00:00.000Z" }),
    ], since);
    expect(plan.lockUserIds).toEqual(["u-committed", "u-intent-only"]);
  });

  it("also locks users whose e-mail address or two-step changed after the backup", () => {
    const plan = planAuthorityReplay([
      rec({ id: "m1", kind: "email_changed", userId: "u-email" }),
      rec({ id: "m2", kind: "mfa_changed", userId: "u-mfa" }),
      rec({ id: "m3", kind: "mfa_changed", userId: "u-mfa" }),
    ], since);
    expect(plan.lockUserIds).toEqual(["u-email", "u-mfa"]);
    expect(plan.eraseUserIds).toEqual([]);
  });

  it("re-erases only committed erasures and reports unconfirmed ones", () => {
    const plan = planAuthorityReplay([
      rec({ id: "e1", kind: "account_erased", userId: "u-erased" }),
      rec({ id: "e1", kind: "account_erased", userId: "u-erased", phase: "committed" }),
      rec({ id: "e2", kind: "account_erased", userId: "u-unconfirmed" }),
    ], since);
    expect(plan.eraseUserIds).toEqual(["u-erased"]);
    expect(plan.unconfirmedErasureUserIds).toEqual(["u-unconfirmed"]);
  });

  it("counts records written shortly before the backup time, inside the clock margin", () => {
    const plan = planAuthorityReplay([rec({ id: "m", at: "2026-12-10T07:55:00.000Z" })], since);
    expect(plan.lockUserIds).toEqual([USER]);
  });
});
