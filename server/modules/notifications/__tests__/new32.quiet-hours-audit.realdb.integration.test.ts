/** NEW-32 / OPS-010: consecutive writes must audit the settings they replace. */
import { eq, sql } from "drizzle-orm";
import type { QueryConfig } from "pg";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { userQuietHours, users } from "@shared/schema";
import { createSignedHousehold, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db, pool } from "../../../db";
import { businessAuditService } from "../../../services/BusinessAuditService";
import type { QuietHoursSettings } from "../../../services/notification/quiet-hours";

const PATH = "/api/notifications/quiet-hours";
const DEFAULT = { enabled: false, startTime: "22:00", endTime: "07:00", timezone: "UTC" };
const EXISTING = { enabled: true, startTime: "20:15", endTime: "05:30", timezone: "Africa/Lusaka" };
const FIRST = { enabled: true, startTime: "23:20", endTime: "08:10", timezone: "America/New_York" };
const SECOND = { enabled: false, startTime: "21:40", endTime: "06:50", timezone: "Europe/London" };
const cases = [
  { name: "no prior row", seed: null },
  { name: "a saved prior row", seed: EXISTING },
];

const put = (actor: SignedHousehold, value: QuietHoursSettings) =>
  request(actor.app).put(PATH).set(actor.headers).send(value);
const read = (actor: SignedHousehold) => request(actor.app).get(PATH).set(actor.headers);
const stored = (userId: string) => db.select().from(userQuietHours).where(eq(userQuietHours.userId, userId));

async function auditRows(userId: string) {
  const result = await pool.query(
    "SELECT user_id, household_id, entity_id, action, details FROM audit_logs WHERE entity_type = 'quiet_hours' AND entity_id = $1",
    [userId],
  );
  return result.rows;
}

async function assertReadback(actor: SignedHousehold, value: QuietHoursSettings, hasRow: boolean) {
  const response = await read(actor).expect(200);
  expect(response.body).toEqual({ success: true, data: value });
  expect(await stored(actor.userId)).toEqual(hasRow ? [{
    userId: actor.userId, enabled: value.enabled, timezone: value.timezone,
    startTime: `${value.startTime}:00`, endTime: `${value.endTime}:00`,
    createdAt: expect.any(Date), updatedAt: expect.any(Date),
  }] : []);
}

async function withinDeadline<T>(work: Promise<T>, ms: number, description: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(description)), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function startWrite(actor: SignedHousehold, value: QuietHoursSettings) {
  return put(actor, value).then(
    ({ status, body }) => ({ status, body }),
    (error: unknown) => ({ error }),
  );
}

async function blockedWriters(firstPid: number, wait: "either write" | "user lock" = "either write") {
  // Match both the original upsert wait and a wait at the user lock. Either
  // must observe the predecessor in the resulting audit, regardless of lock implementation.
  const query: QueryConfig<[number, boolean]> & { query_timeout: number } = {
    text: `SELECT pid FROM pg_stat_activity
      WHERE datname = current_database() AND wait_event_type = 'Lock'
        AND $1::int = ANY(pg_blocking_pids(pid))
        AND (query ILIKE 'select % from "users"%for %update%'
          OR ($2::boolean AND query ILIKE 'insert into "user_quiet_hours"%'))`,
    values: [firstPid, wait === "either write"],
    query_timeout: 1_000,
  };
  return (await pool.query<{ pid: number }>(query)).rows;
}

it.each(cases)("audits the exact predecessor when two signed writes start with $name", async ({ seed }) => {
  const actor = await createSignedHousehold("new32-quiet-chain");
  try {
    if (seed) await db.insert(userQuietHours).values({ userId: actor.userId, ...seed });
    const before = seed ?? DEFAULT;
    await assertReadback(actor, before, seed !== null);
    expect(await auditRows(actor.userId)).toEqual([]);

    const held = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const realLog = businessAuditService.logUpdate.bind(businessAuditService);
    const audit = vi.spyOn(businessAuditService, "logUpdate").mockImplementation(async entry => {
      await realLog(entry);
      if (entry.userId !== actor.userId || entry.entityType !== "quiet_hours"
        || entry.newValue?.startTime !== FIRST.startTime) return;
      if (!entry.tx) throw new Error("Expected a transactional quiet-hours audit");
      const { rows: [backend] } = await entry.tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      held.resolve(backend.pid);
      await withinDeadline(release.promise, 12_000, "The first quiet-hours writer was not released");
    });

    const first = startWrite(actor, FIRST);
    let second: ReturnType<typeof startWrite> | undefined;
    try {
      const firstPid = await withinDeadline(Promise.race([
        held.promise,
        first.then(outcome => {
          throw new Error("The first PUT finished before reaching the audit gate",
            { cause: "error" in outcome ? outcome.error : undefined });
        }),
      ]), 5_000, "The first quiet-hours writer never reached its audit gate");
      second = startWrite(actor, SECOND);
      await expect.poll(() => blockedWriters(firstPid), {
        timeout: 5_000, message: "the second PUT must wait on the first writer's backend",
      }).toHaveLength(1);

      // The first row and audit are still private to its transaction.
      await assertReadback(actor, before, seed !== null);
      expect(await auditRows(actor.userId)).toEqual([]);
    } finally {
      release.resolve();
      await Promise.all([first, second]);
      audit.mockRestore();
    }

    expect(await first).toEqual({ status: 200, body: { success: true, data: FIRST } });
    expect(await second).toEqual({ status: 200, body: { success: true, data: SECOND } });
    await assertReadback(actor, SECOND, true);
    const rows = await auditRows(actor.userId);
    const auditOf = (oldValue: QuietHoursSettings, newValue: QuietHoursSettings) => ({
      user_id: actor.userId, household_id: actor.householdId, entity_id: actor.userId, action: "UPDATE",
      details: expect.objectContaining({ oldValue, newValue }),
    });
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([auditOf(before, FIRST), auditOf(FIRST, SECOND)]));
  } finally {
    await actor.cleanup();
  }
}, 30_000);

it.each(cases)("rolls back the setting and its audit on a late failure with $name", async ({ seed }) => {
  const actor = await createSignedHousehold("new32-quiet-rollback");
  try {
    if (seed) await db.insert(userQuietHours).values({ userId: actor.userId, ...seed });
    const before = await stored(actor.userId);
    const beforeAudits = await auditRows(actor.userId);
    let wroteAudit = false;
    const realLog = businessAuditService.logUpdate.bind(businessAuditService);
    const audit = vi.spyOn(businessAuditService, "logUpdate").mockImplementation(async entry => {
      await realLog(entry);
      if (entry.userId !== actor.userId || entry.entityType !== "quiet_hours") return;
      if (!entry.tx) throw new Error("Expected a transactional quiet-hours audit");
      const result = await entry.tx.execute(sql`
        SELECT 1 FROM audit_logs
        WHERE entity_type = 'quiet_hours' AND entity_id = ${actor.userId}
          AND details->'newValue' = ${JSON.stringify(FIRST)}::jsonb
      `);
      wroteAudit = result.rows.length === 1;
      throw new Error("Synthetic quiet-hours failure after writing the audit");
    });
    try {
      await put(actor, FIRST).expect(500);
    } finally {
      audit.mockRestore();
    }

    expect(wroteAudit).toBe(true);
    expect(await stored(actor.userId)).toEqual(before);
    expect(await auditRows(actor.userId)).toEqual(beforeAudits);
    await assertReadback(actor, seed ?? DEFAULT, seed !== null);
  } finally {
    await actor.cleanup();
  }
}, 30_000);

it("rejects a signed writer that reaches the user lock before erasure commits", async () => {
  const actor = await createSignedHousehold("new32-quiet-erasure");
  const erasedAt = new Date();
  let pending: ReturnType<typeof startWrite> | undefined;
  try {
    await db.insert(userQuietHours).values({ userId: actor.userId, ...EXISTING });
    await assertReadback(actor, EXISTING, true);
    expect(await auditRows(actor.userId)).toEqual([]);

    try {
      // Reproduce the erasure identity boundary with the household left in place.
      await db.transaction(async tx => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, actor.userId)).for("update");
        await tx.delete(userQuietHours).where(eq(userQuietHours.userId, actor.userId));
        await tx.update(users).set({ erasedAt }).where(eq(users.id, actor.userId));
        const { rows: [backend] } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);

        pending = startWrite(actor, SECOND);
        await expect.poll(() => blockedWriters(backend.pid, "user lock"), {
          timeout: 5_000, message: "the signed PUT must pass authentication and wait on the writer's user lock",
        }).toHaveLength(1);
      });
    } finally {
      await pending;
    }

    expect(await pending).toMatchObject({
      status: 401, body: { success: false, error: { code: "UNAUTHORIZED" } },
    });
    expect(await db.select({ erasedAt: users.erasedAt }).from(users).where(eq(users.id, actor.userId)))
      .toEqual([{ erasedAt }]);
    expect(await stored(actor.userId)).toEqual([]);
    expect(await auditRows(actor.userId)).toEqual([]);
  } finally {
    await actor.cleanup();
  }
}, 30_000);
