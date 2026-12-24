import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { and, eq, inArray } from "drizzle-orm";
import type { PoolClient } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, categories, categoryGroups, householdMembers } from "@shared/schema";
import { DEFAULT_CATEGORIES, DEFAULT_CATEGORY_GROUPS } from "../../../config/defaultCategories";
import { db, pool } from "../../../db";
import { a, actors, app, b, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

const trigger = `new32_category_seed_${randomUUID().replaceAll("-", "")}`;
const seedAuditScope = and(
  inArray(auditLogs.householdId, [a, b]),
  inArray(auditLogs.entityType, ["category_seed", "category"]),
);

function seed(role: Role = "admin") {
  const actor = actors.get(role)!;
  return request(app).post("/api/categories/seed")
    .set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id)
    .set("X-Capital-Household", a);
}

async function state() {
  return {
    categories: await db.select().from(categories).where(inArray(categories.householdId, [a, b])).orderBy(categories.id),
    groups: await db.select().from(categoryGroups).where(inArray(categoryGroups.householdId, [a, b])).orderBy(categoryGroups.id),
    audits: await db.select().from(auditLogs).where(seedAuditScope).orderBy(auditLogs.id),
  };
}

async function expectSeeded(response: request.Response, role: Role) {
  const after = await state();
  const addedCategories = after.categories.filter(row => row.householdId === a);
  const addedGroups = after.groups.filter(row => row.householdId === a);
  expect(addedCategories).toHaveLength(DEFAULT_CATEGORIES.length);
  expect(addedGroups).toHaveLength(DEFAULT_CATEGORY_GROUPS.length);
  expect(response.body.data.categories.map((row: { id: string }) => row.id).sort()).toEqual(addedCategories.map(row => row.id));
  expect(response.body.data.groups.map((row: { id: string }) => row.id).sort()).toEqual(addedGroups.map(row => row.id));
  expect(after.audits).toHaveLength(1);
  expect(after.audits[0]).toMatchObject({
    householdId: a, userId: actors.get(role)!.id, action: "CREATE", entityType: "category_seed", entityId: a,
    details: { action: "seed_defaults", categoryCount: addedCategories.length, groupCount: addedGroups.length },
  });
  return after;
}

async function dropFailure() {
  await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_logs; DROP FUNCTION IF EXISTS ${trigger}()`);
}

async function runQueuedSeeds(roles: Role[], beforeRelease?: (holder: PoolClient) => Promise<void>) {
  const holder = await pool.connect();
  let pending: Promise<PromiseSettledResult<request.Response>[]> | undefined;
  let results: PromiseSettledResult<request.Response>[] = [];
  try {
    await holder.query("BEGIN");
    const { rows: [{ pid }] } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
    await holder.query("select id from households where id=$1 for update", [a]);
    pending = Promise.allSettled(roles.map(seed));
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting < roles.length; attempt++) {
      const { rows } = await pool.query<{ pid: number }>(`
        WITH RECURSIVE blocked(pid) AS (
          SELECT $1::int
          UNION
          SELECT activity.pid
          FROM pg_stat_activity activity
          JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
          WHERE activity.datname = current_database()
            AND activity.usename = session_user
            AND activity.wait_event_type = 'Lock'
            AND activity.query ILIKE '%from "households"%for update%'
        )
        SELECT pid FROM blocked WHERE pid <> $1::int
      `, [pid]);
      waiting = rows.length;
      if (waiting < roles.length) await setTimeout(50);
    }
    expect(waiting, "Every Settings seed request must reach the household lock").toBe(roles.length);
    if (beforeRelease) await beforeRelease(holder);
    await holder.query("COMMIT");
  } finally {
    await holder.query("ROLLBACK").catch(() => undefined);
    holder.release();
    results = await pending ?? [];
  }
  return results.map(result => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

describe("NEW-32 Settings default category seed audit", () => {
  beforeAll(async () => {
    await start();
    const [foreignGroup] = await db.insert(categoryGroups).values({
      householdId: b, name: "Foreign custom group", type: "expenses", displayOrder: 80,
    }).returning();
    await db.insert(categories).values({ householdId: b, groupId: foreignGroup.id, name: "Foreign category", displayOrder: 81 });
  }, 30_000);

  beforeEach(async () => {
    await db.delete(auditLogs).where(seedAuditScope);
    await db.delete(categories).where(eq(categories.householdId, a));
    await db.delete(categoryGroups).where(eq(categoryGroups.householdId, a));
    await db.update(householdMembers).set({ role: "admin" }).where(and(
      eq(householdMembers.householdId, a), eq(householdMembers.userId, actors.get("admin")!.id),
    ));
  });

  afterAll(async () => {
    await dropFailure();
    await stop();
  });

  it("commits one batch audit for competing owner/admin requests and rejects repeat", async () => {
    const before = await state();
    const roles = ["owner", "admin"] as const;
    const responses = await runQueuedSeeds([...roles]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    const winner = responses.findIndex(response => response.status === 201);
    const posted = await expectSeeded(responses[winner], roles[winner]);
    expect(posted.groups.filter(row => row.householdId === b)).toEqual(before.groups);
    expect(posted.categories.filter(row => row.householdId === b)).toEqual(before.categories);

    await seed().expect(409);
    expect(await state()).toEqual(posted);
  }, 15_000);

  it("refuses a queued admin after downgrade to member with no seed or audit", async () => {
    const before = await state();
    const [response] = await runQueuedSeeds(["admin"], async holder => {
      const membership = [a, actors.get("admin")!.id];
      await holder.query("SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT", membership);
      const result = await holder.query(
        "UPDATE household_members SET role = 'member' WHERE household_id = $1 AND user_id = $2 AND role = 'admin'",
        membership,
      );
      expect(result.rowCount).toBe(1);
    });
    expect(response.status).toBe(403);
    await seed("member").expect(403);
    expect(await state()).toEqual(before);
  }, 15_000);

  it.each(["groups only", "archived", "soft-deleted"] as const)("preserves an existing %s tree with 409", async kind => {
    const [group] = await db.insert(categoryGroups).values({
      householdId: a, name: "Custom group", type: "expenses", displayOrder: 7,
    }).returning();
    if (kind !== "groups only") {
      await db.insert(categories).values({
        householdId: a, groupId: group.id, name: "Custom category", displayOrder: 8,
        isArchived: kind === "archived", deletedAt: kind === "soft-deleted" ? new Date("2026-01-01T00:00:00Z") : null,
      });
    }
    const before = await state();
    await seed().expect(409);
    expect(await state()).toEqual(before);
  });

  it("rolls back both default tables when their batch audit fails and can be retried", async () => {
    const before = await state();
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.household_id = '${a}'::uuid AND NEW.entity_type = 'category_seed' AND NEW.action = 'CREATE'
          AND (SELECT count(*) FROM categories WHERE household_id = NEW.household_id) = ${DEFAULT_CATEGORIES.length}
          AND (SELECT count(*) FROM category_groups WHERE household_id = NEW.household_id) = ${DEFAULT_CATEGORY_GROUPS.length} THEN
          RAISE EXCEPTION 'Synthetic seed batch audit failure after both inserts';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      const response = await seed();
      expect.soft(response.status).toBe(500);
      expect(await state()).toEqual(before);
    } finally {
      await dropFailure();
    }
    await expectSeeded(await seed().expect(201), "admin");
  });
});
