/**
 * R19 restore-admission barrier. The first start on a restored database must not act on restored
 * state before the operator has checked it and replayed what happened after the backup. With
 * RESTORE_PENDING=true the real initializeServices() (not mocked) leaves the storage purge queue
 * and queued personal exports untouched, and the HTTP app answers nothing but health: no session,
 * no CSRF token, no sign-in. Real Postgres, real local object store.
 *
 * Without the barrier (current main) the boot drain deletes the queued object and the export
 * worker claims the queued export, so this suite fails there.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import request from "supertest";
import sharp from "sharp";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { eq, inArray, sql } from "drizzle-orm";
import { dataExports, householdMembers, households, storageObjects, storagePurgeItems, users } from "@shared/schema";
import { db, pool } from "../../../db";
import { hashPassword } from "../../../auth";
import { getTestApp } from "../../../__tests__/fixtures";
import { resolveObjectStoreConfiguration } from "../../storage/runtime";
import { putUploadObject } from "../../storage/upload-objects";
import { setPersonalExportAutoStart } from "../../../modules/settings/settings.privacy-export.jobs";
import { initializeServices } from "../../../startup";

const password = "SyntheticRestorePending123!";
const householdId = randomUUID();
const userId = randomUUID();
const email = `restore-pending-${userId}@example.invalid`;
const stored = `/uploads/banners/${householdId}/${randomUUID()}.png`;
const originalDir = process.env.PERSONAL_EXPORT_DIR;
/** Long enough for the boot drain and the export worker to act when they are not held back. */
const SETTLE_MS = 3_000;

let app: Awaited<ReturnType<typeof getTestApp>>;
let scratch: string;
let objectKey: string;
let uploadName: string;
let exportId: string;
let cookie: string;

const objectFile = (key: string) => {
  const configuration = resolveObjectStoreConfiguration(process.env);
  if (configuration.driver !== "local") throw new Error("this suite runs on the local-disk driver");
  return path.join(configuration.root, ...key.split("/"));
};
const exists = (file: string) => fs.access(file).then(() => true, () => false);
const sessionRows = async () => Number((await pool.query('SELECT count(*)::int AS n FROM "session"')).rows[0].n);
const settle = () => new Promise((resolve) => setTimeout(resolve, SETTLE_MS));
const sessionExpiry = async () =>
  (await pool.query(`SELECT expire FROM "session" WHERE sess->>'userId' = $1`, [userId])).rows.map((r) => String(r.expire));
const exportStatus = async () =>
  (await db.select({ status: dataExports.status }).from(dataExports).where(eq(dataExports.id, exportId)))[0]?.status;
/** Waits until `done` holds or the settle window ends; returns whether it held. */
async function within(done: () => Promise<boolean>): Promise<boolean> {
  const deadline = Date.now() + SETTLE_MS * 3;
  while (Date.now() < deadline) {
    if (await done()) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return done();
}

beforeAll(async () => {
  setPersonalExportAutoStart(false);
  app = await getTestApp();
  scratch = await fs.mkdtemp(path.join(os.tmpdir(), "pfa-restore-pending-"));
  process.env.PERSONAL_EXPORT_DIR = path.join(scratch, "exports");
  await db.insert(households).values({ id: householdId, name: "Synthetic restore pending", currency: "ZMW" });
  await db.insert(users).values({
    id: userId, email, username: `restore-pending-${userId}`, passwordHash: await hashPassword(password), emailVerified: true,
  });
  await db.insert(householdMembers).values({ userId, householdId, role: "owner" });

  // A stored object an erasure queued for deletion: the boot drain deletes it when it runs.
  const bytes = await sharp({ create: { width: 3, height: 3, channels: 3, background: { r: 10, g: 90, b: 40 } } }).png().toBuffer();
  await putUploadObject({ stored, householdId, purpose: "banner", bytes, mediaType: "image/png", userId });
  const [object] = await db.select({ key: storageObjects.key, uploadName: storageObjects.uploadName })
    .from(storageObjects).where(eq(storageObjects.householdId, householdId));
  objectKey = object.key;
  uploadName = object.uploadName;
  await db.insert(storagePurgeItems).values({ uploadName, objectKey });

  // A queued personal export: the export worker claims and builds it when it runs.
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  cookie = (login.headers["set-cookie"] as unknown as string[]).join("; ");
  await request(app).post("/api/settings/security/step-up").set("Cookie", cookie).send({ password }).expect(200);
  exportId = (await request(app).post("/api/settings/privacy/export").set("Cookie", cookie).send({}).expect(202)).body.data.id;
  setPersonalExportAutoStart(true);
}, 60_000);

afterEach(() => vi.unstubAllEnvs());

afterAll(async () => {
  setPersonalExportAutoStart(false);
  // The positive control lets the worker build this suite's export; wait for it to finish before deleting.
  await within(async () => !["queued", "running"].includes((await exportStatus()) ?? ""));
  await db.delete(storagePurgeItems).where(eq(storagePurgeItems.uploadName, uploadName));
  await db.delete(dataExports).where(eq(dataExports.userId, userId));
  await pool.query(`DELETE FROM "session" WHERE sess->>'userId' = $1`, [userId]);
  await db.delete(householdMembers).where(eq(householdMembers.userId, userId));
  await db.delete(storageObjects).where(eq(storageObjects.householdId, householdId));
  await db.execute(sql`DELETE FROM audit_logs WHERE user_id = ${userId}`).catch(() => undefined);
  await db.delete(users).where(inArray(users.id, [userId]));
  await db.delete(households).where(eq(households.id, householdId));
  await fs.rm(objectFile(objectKey), { force: true });
  if (originalDir === undefined) delete process.env.PERSONAL_EXPORT_DIR;
  else process.env.PERSONAL_EXPORT_DIR = originalDir;
  await fs.rm(scratch, { recursive: true, force: true });
}, 60_000);

describe("RESTORE_PENDING=true", () => {
  it("boots the real services without draining the purge queue or claiming a queued export", async () => {
    vi.stubEnv("RESTORE_PENDING", "true");
    expect(await exists(objectFile(objectKey))).toBe(true);

    initializeServices();
    await settle();

    const [purge] = await db.select().from(storagePurgeItems).where(eq(storagePurgeItems.uploadName, uploadName));
    expect(purge).toMatchObject({ objectKey, attempts: 0, lastAttemptAt: null });
    expect(await exists(objectFile(objectKey))).toBe(true);
    expect(await exportStatus()).toBe("queued");
  }, 30_000);

  it("answers only health: every other request is 503 RESTORE_PENDING and no session is written or touched", async () => {
    vi.stubEnv("RESTORE_PENDING", "true");
    const before = await sessionRows();
    const expiryBefore = await sessionExpiry();
    expect(expiryBefore).toHaveLength(1);

    await request(app).get("/healthz").expect(200);
    const ready = await request(app).get("/health/ready").expect(503);
    expect(ready.body).toEqual({ status: "restore_pending" });

    for (const [method, url] of [["get", "/api/csrf-token"], ["post", "/api/auth/login"], ["get", "/api/auth/me"], ["get", "/"]] as const) {
      const response = await request(app)[method](url).send(method === "post" ? { email, password } : undefined);
      expect(response.status, `${method.toUpperCase()} ${url}`).toBe(503);
      expect(response.body).toMatchObject({ success: false, error: { code: "RESTORE_PENDING" } });
      expect(response.headers["set-cookie"], `${method.toUpperCase()} ${url} sets no cookie`).toBeUndefined();
    }
    // A session that existed before the restore is not admitted and its row is not touched.
    const signedIn = await request(app).get("/api/auth/me").set("Cookie", cookie).expect(503);
    expect(signedIn.body).toMatchObject({ success: false, error: { code: "RESTORE_PENDING" } });
    expect(signedIn.headers["set-cookie"]).toBeUndefined();

    expect(await sessionRows()).toBe(before);
    expect(await sessionExpiry()).toEqual(expiryBefore);
  });

  it("serves normally once the flag is lifted", async () => {
    await request(app).get("/api/csrf-token").expect(200);
    await request(app).get("/api/auth/me").set("Cookie", cookie).expect(200);
    const ready = await request(app).get("/health/ready");
    expect(ready.body.status).not.toBe("restore_pending");
  });
});

describe("RESTORE_PENDING unset (positive control)", () => {
  it("the same real boot drains the queued object and claims the queued export", async () => {
    initializeServices();

    expect(await within(async () =>
      (await db.select().from(storagePurgeItems).where(eq(storagePurgeItems.uploadName, uploadName))).length === 0)).toBe(true);
    expect(await exists(objectFile(objectKey))).toBe(false);
    expect(await within(async () => (await exportStatus()) !== "queued")).toBe(true);
  }, 30_000);
});
