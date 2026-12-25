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
  authorityLogProblem,
  parseAuthorityLog,
  planAuthorityReplay,
  recordAuthorityCommitted,
  recordAuthorityIntent,
  type AuthorityRecord,
} from "../authorityLog";
import { parseReplayArgs } from "../replayArgs";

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

  it("skips and reports writes a crash cut short, wherever they are", () => {
    const parsed = parseAuthorityLog(`{"v":1,"id":"b","pha\n${line({})}\n{"v":1,"id":"c`);
    expect(parsed.records).toHaveLength(1);
    expect(parsed.tornLines).toEqual([1, 3]);
  });

  it("refuses a line that is JSON but not a valid record", () => {
    expect(() => parseAuthorityLog(`${line({ kind: "role_changed" as never })}\n${line({})}\n`)).toThrow(/line 1/);
    expect(() => parseAuthorityLog(`${line({})}\n{"v":1}\n`)).toThrow(/line 2/);
  });

  it("a record appended after a cut-short write stays whole", async () => {
    await fs.writeFile(path.join(dir, AUTHORITY_LOG_FILE), '{"v":1,"id":"torn","pha');
    await recordAuthorityIntent("mfa_changed", USER, env());
    const parsed = parseAuthorityLog(await readLog());
    expect(parsed.tornLines).toEqual([1]);
    expect(parsed.records.map((r) => r.kind)).toEqual(["mfa_changed"]);
  });
});

describe("where the log may live", () => {
  it("never creates the directory: a missing mount refuses the change", async () => {
    const missing = path.join(dir, "not-mounted");
    await expect(recordAuthorityIntent("password_changed", USER, { AUTHORITY_LOG_DIR: missing })).rejects.toMatchObject({ statusCode: 503 });
    await expect(fs.access(missing)).rejects.toThrow();
    expect(await authorityLogProblem({ AUTHORITY_LOG_DIR: missing })).toMatch(/not writable/);
  });

  it("refuses a relative path and a path inside uploads/", async () => {
    expect(await authorityLogProblem({ AUTHORITY_LOG_DIR: "authority-log" })).toMatch(/absolute/);
    expect(await authorityLogProblem({ AUTHORITY_LOG_DIR: path.join(process.cwd(), "uploads", "log") })).toMatch(/uploads/);
  });

  it("accepts an existing writable absolute directory", async () => {
    expect(await authorityLogProblem(env())).toBeNull();
  });

  it("on a restored database reports a missing log and never creates one", async () => {
    const pending = { ...env(), RESTORE_PENDING: "true" };
    expect(await authorityLogProblem(pending)).toMatch(/log is missing/);
    expect(await fs.readdir(dir)).toEqual([]);

    await fs.writeFile(path.join(dir, AUTHORITY_LOG_FILE), "captured\n");
    expect(await authorityLogProblem(pending)).toBeNull();
    expect(await readLog()).toBe("captured\n");
  });
});

describe("replay arguments", () => {
  it("reads --log-source as bytes and SHA-256, and refuses anything else", () => {
    const digest = "ab".repeat(32);
    const parse = (value: string) => parseReplayArgs(["--since", "2026-12-10T07:20:21Z", "--log-source", value]);
    expect(parse(`412:${digest.toUpperCase()}`)).toMatchObject({ logSource: { bytes: 412, sha256: digest } });
    for (const bad of [digest, `0:${digest}`, `412:${digest.slice(1)}`, `412 ${digest}`]) expect(() => parse(bad)).toThrow(/--log-source/);
    expect(() => parseReplayArgs(["--release-user", "u-1", "--mailbox-verified-by", "ref 1", "--log-source", `412:${digest}`])).toThrow(/on its own/);
  });

  it("refuses an unknown flag, so a typo never turns a dry run live", () => {
    expect(() => parseReplayArgs(["--since", "2026-12-10T07:20:21Z", "--dryrun"])).toThrow(/Unknown argument/);
  });

  it("refuses a missing or zone-less --since", () => {
    expect(() => parseReplayArgs(["--dry-run"])).toThrow(/--since/);
    expect(() => parseReplayArgs(["--since", "2026-12-10T07:20:21"])).toThrow(/--since/);
  });

  it("reads every replay flag; --erase-unconfirmed names each user", () => {
    expect(parseReplayArgs(["--since", "2026-12-10T07:20:21+02:00", "--dry-run", "--confirm-session-secret-rotated",
      "--erase-unconfirmed", "u-1", "--erase-unconfirmed", "u-2"]))
      .toEqual({ mode: "replay", since: new Date("2026-12-10T05:20:21Z"), dryRun: true, sessionSecretRotated: true,
        eraseUnconfirmed: ["u-1", "u-2"], allowMissingLog: false });
    expect(() => parseReplayArgs(["--since", "2026-12-10T07:20:21Z", "--erase-unconfirmed"])).toThrow(/needs a value/);
  });

  it("release runs on its own and never mixes with replay flags", () => {
    expect(parseReplayArgs(["--release-user", "u-1", "--mailbox-verified-by", "call 11 Dec", "--email", "a@example.invalid"]))
      .toEqual({ mode: "release", userId: "u-1", mailboxVerifiedBy: "call 11 Dec", email: "a@example.invalid", keepErasures: [] });
    expect(parseReplayArgs(["--release-user", "u-1", "--mailbox-verified-by", "call", "--keep-erasure", "r-1", "--erasure-evidence", "ticket 9"]))
      .toEqual({ mode: "release", userId: "u-1", mailboxVerifiedBy: "call", keepErasures: ["r-1"], erasureEvidence: "ticket 9" });
    expect(() => parseReplayArgs(["--release-user", "u-1"])).toThrow(/mailbox-verified-by/);
    expect(() => parseReplayArgs(["--release-user", "u-1", "--mailbox-verified-by", "call", "--dry-run"])).toThrow(/on its own/);
    expect(() => parseReplayArgs(["--email", "a@example.invalid"])).toThrow(/on its own/);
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

  it("locks two-step changers until reset, and holds address changers for an operator", () => {
    const plan = planAuthorityReplay([
      rec({ id: "m1", kind: "email_changed", userId: "u-email" }),
      rec({ id: "m2", kind: "mfa_changed", userId: "u-mfa" }),
      rec({ id: "m3", kind: "mfa_changed", userId: "u-mfa" }),
      rec({ id: "m4", kind: "password_changed", userId: "u-email" }),
    ], since);
    expect(plan.lockUserIds).toEqual(["u-mfa"]);
    // A reset link to the restored address would not prove control; the hold is the stricter lock.
    expect(plan.holdUserIds).toEqual(["u-email"]);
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
    // Its commit may have happened with only the line lost: the account stays shut until decided.
    expect(plan.holdUserIds).toEqual(["u-unconfirmed"]);
    expect(plan.lockUserIds).toEqual([]);
  });

  it("counts records written shortly before the backup time, inside the clock margin", () => {
    const plan = planAuthorityReplay([rec({ id: "m", at: "2026-12-10T07:55:00.000Z" })], since);
    expect(plan.lockUserIds).toEqual([USER]);
  });
});
