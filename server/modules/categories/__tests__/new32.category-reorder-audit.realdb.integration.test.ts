import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { and, eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, categories, categoryGroups, householdMembers } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, b, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

const trigger = `new32_reorder_${randomUUID().replaceAll("-", "")}`;
const group = randomUUID(), otherGroup = randomUUID(), foreignGroup = randomUUID();
const first = randomUUID(), second = randomUUID(), archived = randomUUID();
const other = randomUUID(), foreign = randomUUID();
const householdIds = [a, b];

const categoryWriter = {
  path: "/api/categories/reorder",
  body: { groupId: group, categoryIds: [second, first] },
  entityType: "category_order",
  action: "reorder_categories",
  table: "categories",
  changes: [{ id: first, before: 5, after: 18 }, { id: second, before: 18, after: 5 }],
} as const;

const groupWriter = {
  path: "/api/categories/groups/reorder",
  body: { groupIds: [otherGroup, group] },
  entityType: "category_group_order",
  action: "reorder_groups",
  table: "category_groups",
  changes: [{ id: group, before: 4, after: 1 }, { id: otherGroup, before: 8, after: 0 }],
} as const;

function signed(req: request.Test, role: Role = "member") {
  const actor = actors.get(role)!;
  return req.set("Cookie", actor.cookie).set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}

async function snapshot() {
  return {
    categories: await db.select().from(categories).where(inArray(categories.householdId, householdIds)).orderBy(categories.id),
    groups: await db.select().from(categoryGroups).where(inArray(categoryGroups.householdId, householdIds)).orderBy(categoryGroups.id),
    audits: await db.select().from(auditLogs).where(and(
      inArray(auditLogs.householdId, householdIds),
      inArray(auditLogs.entityType, [categoryWriter.entityType, groupWriter.entityType]),
    )).orderBy(auditLogs.id),
  };
}

async function removeAuditFailure() {
  await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_logs; DROP FUNCTION IF EXISTS ${trigger}()`);
}

beforeAll(start);
afterAll(async () => {
  await removeAuditFailure();
  await stop();
});

beforeEach(async () => {
  await db.delete(categoryGroups).where(inArray(categoryGroups.householdId, householdIds));
  await db.delete(auditLogs).where(inArray(auditLogs.householdId, householdIds));
  await db.update(householdMembers).set({ role: "member" })
    .where(and(eq(householdMembers.householdId, a), eq(householdMembers.userId, actors.get("member")!.id)));
  await db.insert(categoryGroups).values([
    { id: group, householdId: a, name: "Food", type: "expenses", displayOrder: 4 },
    { id: otherGroup, householdId: a, name: "Salary", type: "income", displayOrder: 8 },
    { id: foreignGroup, householdId: b, name: "Foreign group", type: "expenses", displayOrder: 0 },
  ]);
  await db.insert(categories).values([
    { id: first, householdId: a, groupId: group, name: "Groceries", displayOrder: 5 },
    { id: archived, householdId: a, groupId: group, name: "Archived food", displayOrder: 10, isArchived: true },
    { id: second, householdId: a, groupId: group, name: "Eating out", displayOrder: 18 },
    { id: other, householdId: a, groupId: otherGroup, name: "Company", displayOrder: 3 },
    { id: foreign, householdId: b, groupId: foreignGroup, name: "Foreign category", displayOrder: 3 },
  ]);
});

describe("NEW-32 signed category reorder", () => {
  it.each([categoryWriter, groupWriter])("rolls back $entityType if its audit fails after both writes, then retries", async writer => {
    const before = await snapshot();
    const [one, two] = writer.changes;
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.household_id = '${a}'::uuid AND NEW.entity_type = '${writer.entityType}' AND NEW.action = 'UPDATE'
          AND (SELECT display_order FROM ${writer.table} WHERE id = '${one.id}'::uuid) = ${one.after}
          AND (SELECT display_order FROM ${writer.table} WHERE id = '${two.id}'::uuid) = ${two.after} THEN
          RAISE EXCEPTION 'Synthetic reorder audit failure after both writes';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      await signed(request(app).put(writer.path)).send(writer.body).expect(500);
      expect(await snapshot()).toEqual(before);
    } finally {
      await removeAuditFailure();
    }

    await signed(request(app).put(writer.path)).send(writer.body).expect(204);
    const after = await snapshot();
    const expected = {
      householdId: a, userId: actors.get("member")!.id, entityId: a, entityType: writer.entityType, action: "UPDATE",
      details: { action: writer.action, positions: expect.arrayContaining([...writer.changes]) },
    };
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]).toMatchObject(expected);
    const rows = writer.table === "categories" ? after.categories : after.groups;
    for (const change of writer.changes) {
      expect(rows.find(row => row.id === change.id)?.displayOrder).toBe(change.after);
    }

    await signed(request(app).put(writer.path)).send(writer.body).expect(204);
    expect((await snapshot()).audits).toEqual(after.audits);
  });

  it.each([categoryWriter, groupWriter])("refuses a queued $entityType writer after demotion", async writer => {
    const before = await snapshot();
    const holder = await pool.connect();
    let pending: Promise<request.Response> | undefined;
    try {
      await holder.query("BEGIN");
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
      await holder.query("SELECT id FROM households WHERE id = $1 FOR UPDATE", [a]);
      pending = signed(request(app).put(writer.path)).send(writer.body).then(response => response);
      const deadline = Date.now() + 8000;
      let waiting = false;
      while (!waiting && Date.now() < deadline) {
        const active = await pool.query(
          `SELECT pid FROM pg_stat_activity
           WHERE datname = current_database() AND usename = session_user
             AND $1 = ANY(pg_blocking_pids(pid))
             AND wait_event_type = 'Lock' AND query ILIKE '%from "households"%for no key update%'`, [pid],
        );
        waiting = active.rows.length === 1;
        if (!waiting) await setTimeout(25);
      }
      expect(waiting).toBe(true);
      const membership = [a, actors.get("member")!.id];
      await holder.query("SELECT user_id FROM household_members WHERE household_id = $1 AND user_id = $2 FOR UPDATE NOWAIT", membership);
      const demoted = await holder.query(
        "UPDATE household_members SET role = 'view_only' WHERE household_id = $1 AND user_id = $2 AND role = 'member'",
        membership,
      );
      expect(demoted.rowCount).toBe(1);
      await holder.query("COMMIT");
      expect((await pending).status).toBe(403);
      expect(await snapshot()).toEqual(before);
    } finally {
      await holder.query("ROLLBACK");
      holder.release();
      if (pending) await Promise.allSettled([pending]);
    }
  }, 15_000);

  it("preserves archived and other-group slots in the signed readback and treats an exact repeat as a no-op", async () => {
    const before = await snapshot();
    await signed(request(app).put(categoryWriter.path)).send(categoryWriter.body).expect(204);
    const response = await signed(request(app).get("/api/categories?includeArchived=true&includeStats=true")).expect(200);
    expect(response.body.data.categories
      .filter((row: { groupId: string }) => row.groupId === group)
      .map((row: { id: string; displayOrder: number }) => [row.id, row.displayOrder]))
      .toEqual([[second, 5], [archived, 10], [first, 18]]);
    const after = await snapshot();
    const changedIds = new Set<string>([first, second]);
    expect(after.categories.filter(row => !changedIds.has(row.id)))
      .toEqual(before.categories.filter(row => !changedIds.has(row.id)));
    expect(after.groups).toEqual(before.groups);
    expect(after.audits).toHaveLength(1);
    await signed(request(app).put(categoryWriter.path)).send(categoryWriter.body).expect(204);
    expect(await snapshot()).toEqual(after);
  });

  it.each([archived, second])("refuses a changed slot tied with category %s", async tied => {
    await db.update(categories).set({ displayOrder: 5 }).where(eq(categories.id, tied));
    const before = await snapshot();
    // For a tie between both submitted IDs, request the reverse of the canonical read order.
    const categoryIds = tied === second ? [first, second].sort().reverse() : [second, first];
    const response = await signed(request(app).put(categoryWriter.path)).send({ groupId: group, categoryIds }).expect(409);
    expect(response.body.error).toMatchObject({
      code: "CATEGORY_ORDER_TIE", message: expect.stringMatching(/same position/i),
    });
    expect(await snapshot()).toEqual(before);
  });

  it("rejects foreign, wrong-group and duplicate scoped IDs without writes", async () => {
    const before = await snapshot();
    for (const [id, status] of [[foreign, 404], [other, 404], [first.toUpperCase(), 400]] as const) {
      await signed(request(app).put(categoryWriter.path)).send({ groupId: group, categoryIds: [first, id] }).expect(status);
    }
    await signed(request(app).put(groupWriter.path)).send({ groupIds: [otherGroup, foreignGroup, group] }).expect(404);
    expect(await snapshot()).toEqual(before);
  });

  it("keeps the legacy category offsets, leaving foreign and omitted rows unchanged", async () => {
    const before = await snapshot();
    await signed(request(app).put(categoryWriter.path)).send({ categoryIds: [other, foreign, first] }).expect(204);
    const after = await snapshot();
    expect(after.categories.find(row => row.id === other)?.displayOrder).toBe(0);
    expect(after.categories.find(row => row.id === first)?.displayOrder).toBe(2);
    const changedIds = new Set<string>([first, other]);
    expect(after.categories.filter(row => !changedIds.has(row.id)))
      .toEqual(before.categories.filter(row => !changedIds.has(row.id)));
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0].details).toMatchObject({ positions: expect.arrayContaining([
      { id: other, before: 3, after: 0 }, { id: first, before: 5, after: 2 },
    ]) });
    expect(JSON.stringify(after.audits[0].details)).not.toContain(foreign);
  });
});
