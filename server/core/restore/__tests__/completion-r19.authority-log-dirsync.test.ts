/**
 * R19 (Codex HOLD 11 Dec): the first record in a new log is durable only once its directory entry
 * is synced. On Linux a failed directory sync must refuse the change (503), never report success.
 */
import * as os from "node:os";
import * as path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The log directory's open is simulated, so the result is the same on Windows and Linux.
const directory = vi.hoisted(() => ({ path: "", fail: false, opens: 0 }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  const open = (async (file: string, ...rest: unknown[]) => {
    if (directory.path && file === directory.path) {
      directory.opens += 1;
      if (directory.fail) throw Object.assign(new Error("I/O error"), { code: "EIO" });
      return { sync: async () => undefined, close: async () => undefined };
    }
    return (actual.open as (...args: unknown[]) => unknown)(file, ...rest);
  }) as typeof actual.open;
  return { ...actual, open, default: { ...actual, open } };
});

const { recordAuthorityIntent } = await import("../authorityLog");
const realPlatform = process.platform;
let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), "pfa-authority-dirsync-"));
  Object.assign(directory, { path: dir, fail: false, opens: 0 });
  Object.defineProperty(process, "platform", { value: "linux" });
});

afterEach(async () => {
  Object.defineProperty(process, "platform", { value: realPlatform });
  directory.path = "";
  await rm(dir, { recursive: true, force: true });
});

describe("first-record directory sync", () => {
  it("refuses the change with 503 when the directory entry cannot be synced", async () => {
    directory.fail = true;
    await expect(recordAuthorityIntent("password_changed", "user-1", { AUTHORITY_LOG_DIR: dir }))
      .rejects.toMatchObject({ statusCode: 503 });
  });

  it("syncs only for the first record: later records do not reopen the directory", async () => {
    await recordAuthorityIntent("password_changed", "user-1", { AUTHORITY_LOG_DIR: dir });
    expect(directory.opens).toBe(1);
    directory.fail = true;
    await expect(recordAuthorityIntent("mfa_changed", "user-1", { AUTHORITY_LOG_DIR: dir })).resolves.toEqual(expect.any(String));
    expect(directory.opens).toBe(1);
  });
});
