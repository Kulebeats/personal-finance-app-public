import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { and, eq, inArray, or } from "drizzle-orm";
import type { PoolClient } from "pg";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, categories, categoryGroups, householdMembers } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, b, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

const localGroup = randomUUID(), foreignGroup = randomUUID();
const trigger = `new32_category_create_${randomUUID().replaceAll("-", "")}`;
const writers = [
  { entityType: "category", path: "/api/categories", name: "Manual category", displayOrder: 9,
    fields: { groupId: localGroup, includeInBudget: false, rolloverEnabled: true, rolloverStartBalance: "10.50" },
    auditFields: { groupId: localGroup } },
  { entityType: "category_group", path: "/api/categories/groups", name: "Manual group", displayOrder: 13,
    fields: { type: "expense", budgetMode: "by_group" }, auditFields: { type: "expense" } },
] as const;
type Writer = (typeof writers)[number];

function post(writer: Writer, overrides: Record<string, unknown> = {}, role: Role = "member") {
  const actor = actors.get(role)!;
  return request(app).post(writer.path)
    .set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id)
    .set("X-Capital-Household", a)
    .send({ name: writer.name, ...writer.fields, ...overrides });
}

function scopedAudits() {
  return and(
    inArray(auditLogs.entityType, ["category", "category_group"]),
    or(inArray(auditLogs.householdId, [a, b]), eq(auditLogs.userId, actors.get("member")!.id)),
  );
}

async function state() {
  return {
    categories: await db.select().from(categories).where(inArray(categories.householdId, [a, b])).orderBy(categories.id),
    groups: await db.select().from(categoryGroups).where(inArray(categoryGroups.householdId, [a, b])).orderBy(categoryGroups.id),
    audits: await db.select().from(auditLogs).where(scopedAudits()).orderBy(auditLogs.id),
  };
}

async function dropFailure() {
  await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_logs; DROP FUNCTION IF EXISTS ${trigger}()`);
}

async function rejectCreateAudit(writer: Writer) {
  await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.household_id = '${a}'::uuid AND NEW.entity_type = '${writer.entityType}' AND NEW.action = 'CREATE' THEN
        RAISE EXCEPTION 'Synthetic manual category creation audit failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
}

async function releaseQueuedRequests(makeRequests: () => request.Test[], whileQueued?: (holder: PoolClient) => Promise<void>) {
  const holder = await pool.connect();
  let pending: Promise<PromiseSettledResult<request.Response>[]> | undefined;
  let results: PromiseSettledResult<request.Response>[] = [];
  try {
    await holder.query("BEGIN");
    const { rows: [{ pid }] } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
    await holder.query("select id from households where id=$1 for update", [a]);
    const requests = makeRequests();
    pending = Promise.allSettled(requests);
    // A second writer can wait behind the first writer in the tuple-lock queue.
    let waiting = 0;
    for (let attempt = 0; attempt < 100 && waiting < requests.length; attempt++) {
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
            AND activity.query ILIKE '%from "households"%for no key update%'
        )
        SELECT pid FROM blocked WHERE pid <> $1::int
      `, [pid]);
      waiting = rows.length;
      if (waiting < requests.length) await setTimeout(50);
    }
    expect(waiting, "Every submitted create must reach the fixture household lock").toBe(requests.length);
    if (whileQueued) await whileQueued(holder);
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

describe("NEW-32 manual category and group creation audits", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await db.delete(auditLogs).where(scopedAudits());
    await db.delete(categories).where(inArray(categories.householdId, [a, b]));
    await db.delete(categoryGroups).where(inArray(categoryGroups.householdId, [a, b]));
    await db.update(householdMembers).set({ role: "member" }).where(and(
      eq(householdMembers.householdId, a), eq(householdMembers.userId, actors.get("member")!.id),
    ));
    await db.insert(categoryGroups).values([
      { id: localGroup, householdId: a, name: "Local group", type: "expense", displayOrder: 12 },
      { id: foreignGroup, householdId: b, name: "Foreign group", type: "expense", displayOrder: 70 },
    ]);
    await db.insert(categories).values([
      { householdId: a, groupId: localGroup, name: "Local category", displayOrder: 8 },
      { householdId: b, groupId: foreignGroup, name: "Foreign category", displayOrder: 40 },
    ]);
  });

  afterAll(async () => {
    await dropFailure();
    await stop();
  });

  it.each(writers)("$entityType rolls back on audit failure and retries at the correct position", async writer => {
    const before = await state();
    await rejectCreateAudit(writer);
    try {
      const response = await post(writer);
      expect.soft(response.status).toBe(500);
      expect(await state()).toEqual(before);
    } finally {
      await dropFailure();
    }

    const response = await post(writer).expect(201);
    const after = await state();
    const saved = writer.entityType === "category" ? response.body.data.category : response.body.data.group;
    const persisted = writer.entityType === "category" ? after.categories : after.groups;
    expect(persisted.find(row => row.id === saved.id)).toMatchObject({
      householdId: a, name: writer.name, displayOrder: writer.displayOrder, ...writer.fields,
    });
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]).toMatchObject({
      householdId: a, userId: actors.get("member")!.id, action: "CREATE", entityType: writer.entityType, entityId: saved.id,
      details: { newValue: { name: writer.name, ...writer.auditFields } },
    });

    await post(writer, { name: writer.name.toUpperCase() }).expect(409);
    expect(await state()).toEqual(after);
  });

  it.each(writers)("$entityType serializes case-insensitive duplicate creates", async writer => {
    const responses = await releaseQueuedRequests(() => [post(writer), post(writer, { name: writer.name.toUpperCase() })]);
    expect(responses.map(response => response.status).sort()).toEqual([201, 409]);
    const after = await state();
    const rows = writer.entityType === "category" ? after.categories : after.groups;
    const created = rows.filter(row => row.householdId === a && row.name.toLowerCase() === writer.name.toLowerCase());
    expect(created).toHaveLength(1);
    expect(created[0].displayOrder).toBe(writer.displayOrder);
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]).toMatchObject({ action: "CREATE", entityType: writer.entityType, entityId: created[0].id });
  }, 15_000);

  it.each(writers)("$entityType rechecks the membership after a queued writer loses access", async writer => {
    const before = await state();
    const [response] = await releaseQueuedRequests(() => [post(writer)], async holder => {
      const membership = [a, actors.get("member")!.id];
      // A writer holding membership ahead of the household must fail this probe immediately.
      await holder.query("SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT", membership);
      const result = await holder.query(
        "UPDATE household_members SET role = 'view_only' WHERE household_id = $1 AND user_id = $2 AND role = 'member'",
        membership,
      );
      expect(result.rowCount).toBe(1);
    });
    expect(response.status).toBe(403);
    expect(await state()).toEqual(before);
  }, 15_000);

  it("refuses foreign category groups and read-only creates without recording an audit", async () => {
    const before = await state();
    await post(writers[0], { groupId: foreignGroup }).expect(404);
    await post(writers[0], {}, "view_only").expect(403);
    await post(writers[1], {}, "view_only").expect(403);
    expect(await state()).toEqual(before);
  });
});
