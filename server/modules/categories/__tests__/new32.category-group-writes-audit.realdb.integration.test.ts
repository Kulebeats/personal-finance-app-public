import { randomUUID } from "node:crypto";
import { setTimeout } from "node:timers/promises";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogs, budgets, categories, categoryGroups, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { a, actors, app, b, ids, resetAccountsAndMembership, start, stop, type Role } from
  "../../tags/__tests__/completion-r04.tags.fixture";

const group = randomUUID(), foreignGroup = randomUUID();
const category = randomUUID(), controlCategory = randomUUID();
const categoryBudget = randomUUID(), groupBudget = randomUUID(), controlBudget = randomUUID();
const groupIds = [group, foreignGroup];
const trigger = `new32_group_${randomUUID().replaceAll("-", "")}`;
const createdAt = new Date("2026-10-01T00:00:00Z");

type Action = "UPDATE" | "DELETE" | "RESTORE";
type ProgressRow = { id: string; spent: MoneyDto; remaining: MoneyDto };
type MoneyDto = { amount: string; currency: string };
const money = (amount: string): MoneyDto => ({ amount, currency: "ZMW" });

function signed(call: request.Test, role: Role = "member") {
  const actor = actors.get(role)!;
  return call.set("Cookie", actor.cookie).set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}

function write(action: Action, id = group, role: Role = "member") {
  const path = `/api/categories/groups/${id}`;
  if (action === "DELETE") return signed(request(app).delete(path), role);
  if (action === "RESTORE") return signed(request(app).put(`${path}/restore`), role);
  return signed(request(app).put(path), role).send({ budgetMode: "by_group" });
}

async function state() {
  return {
    groups: await db.select().from(categoryGroups).where(inArray(categoryGroups.id, groupIds)).orderBy(categoryGroups.id),
    audits: await db.select().from(auditLogs).where(inArray(auditLogs.entityId, groupIds)).orderBy(auditLogs.id),
  };
}

async function progress() {
  const response = await signed(request(app).get("/api/budgets/progress?year=2026&month=10")).expect(200);
  const rows = response.body.data as ProgressRow[];
  return rows.map(({ id, spent, remaining }) => ({ id, spent, remaining })).sort((left, right) =>
    left.id.localeCompare(right.id),
  );
}

function expectedProgress(id?: string, remaining?: string): ProgressRow[] {
  const control = { id: controlBudget, spent: money("0.00"), remaining: money("50.00") };
  return id && remaining
    ? [control, { id, spent: money("20.00"), remaining: money(remaining) }].sort((left, right) =>
        left.id.localeCompare(right.id),
      )
    : [control];
}

async function dropFailure() {
  await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_logs; DROP FUNCTION IF EXISTS ${trigger}()`);
}

const fromCategory = { budgetMode: "by_category", isArchived: false } as const;
const fromGroup = { budgetMode: "by_group", isArchived: false } as const;
const archived = { budgetMode: "by_group", isArchived: true } as const;
const transitions = [
  { action: "UPDATE", before: fromCategory, after: fromGroup, initial: expectedProgress(categoryBudget, "80.00"),
    next: expectedProgress(groupBudget, "180.00") },
  { action: "DELETE", before: fromGroup, after: archived, initial: expectedProgress(groupBudget, "180.00"),
    next: expectedProgress() },
  { action: "RESTORE", before: archived, after: fromGroup, initial: expectedProgress(),
    next: expectedProgress(groupBudget, "180.00") },
] as const;

describe("NEW-32 category group budget writes", () => {
  const clock = new Date("2026-11-15T12:00:00Z");

  beforeAll(async () => {
    await start();
    await resetAccountsAndMembership();
    await db.insert(categoryGroups).values([
      { id: group, householdId: a, name: "Local budget group", type: "expense", displayOrder: 1 },
      { id: foreignGroup, householdId: b, name: "Foreign budget group", type: "expense", displayOrder: 1 },
    ]);
    await db.insert(categories).values([
      { id: category, groupId: group, householdId: a, name: "Grouped category", includeInBudget: true, displayOrder: 1 },
      { id: controlCategory, householdId: a, name: "Ungrouped control", includeInBudget: true, displayOrder: 2 },
    ]);
    await db.insert(budgets).values([
      { id: categoryBudget, categoryId: category, name: "Category limit", amount: "100.00" },
      { id: groupBudget, categoryGroupId: group, name: "Group limit", amount: "200.00" },
      { id: controlBudget, categoryId: controlCategory, name: "Control limit", amount: "50.00" },
    ].map(row => ({ ...row, householdId: a, period: "monthly" as const, currency: "ZMW", createdAt, updatedAt: createdAt })));
    await db.insert(transactions).values({
      householdId: a, accountId: ids.sharedAccount, ownerUserId: actors.get("member")!.id,
      categoryId: category, date: "2026-10-05", name: "Recognized group expense", amount: "20.00",
      type: "expense", currency: "ZMW", status: "cleared", isPending: false, isPrivate: false, isExcludedFromBudget: false,
    });
    vi.spyOn(calendarClock, "now").mockReturnValue(clock);
  }, 30_000);

  beforeEach(async () => {
    await db.delete(auditLogs).where(inArray(auditLogs.entityId, groupIds));
    await db.update(categoryGroups).set({ ...fromCategory, updatedAt: createdAt }).where(eq(categoryGroups.id, group));
  });

  afterAll(async () => {
    vi.restoreAllMocks();
    await dropFailure();
    await db.delete(auditLogs).where(inArray(auditLogs.entityId, groupIds));
    await stop();
  });

  it.each(transitions)("$action changes signed Progress and writes one audit and leaves an unchanged repeat alone", async transition => {
    await db.update(categoryGroups).set(transition.before).where(eq(categoryGroups.id, group));
    expect(await progress()).toEqual(transition.initial);
    const saved = await write(transition.action).expect(200);
    expect(saved.body.data.group).toMatchObject(transition.after);
    const posted = await state();
    expect(posted.groups.find(row => row.id === group)).toMatchObject(transition.after);
    expect(posted.audits).toHaveLength(1);
    expect(posted.audits[0]).toMatchObject({
      householdId: a, userId: actors.get("member")!.id, entityType: "category_group", entityId: group,
      action: transition.action,
      details: { oldValue: transition.before, newValue: transition.after },
    });
    expect(await progress()).toEqual(transition.next);

    const repeated = await write(transition.action).expect(200);
    expect(repeated.body.data.group).toEqual(saved.body.data.group);
    expect(await state()).toEqual(posted);
    expect(await progress()).toEqual(transition.next);
  });

  it.each(transitions)("$action rolls back the setting and Progress when the audit insert fails", async transition => {
    await db.update(categoryGroups).set(transition.before).where(eq(categoryGroups.id, group));
    const before = await state();
    expect(await progress()).toEqual(transition.initial);
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.entity_type = 'category_group' AND NEW.entity_id = '${group}'::uuid THEN
          RAISE EXCEPTION 'Synthetic category group audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
    try {
      const response = await write(transition.action);
      expect.soft(response.status).toBe(500);
      expect.soft(await state()).toEqual(before);
      expect(await progress()).toEqual(transition.initial);
    } finally {
      await dropFailure();
    }

    await write(transition.action).expect(200);
    expect(await progress()).toEqual(transition.next);
    const retried = await state();
    expect(retried.audits).toHaveLength(1);
    expect(retried.audits[0]).toMatchObject({ action: transition.action, entityId: group });
  });

  it("refuses foreign groups and read-only actors for every write", async () => {
    const before = await state();
    for (const { action } of transitions) {
      await write(action, foreignGroup).expect(404);
      await write(action, group, "view_only").expect(403);
    }
    expect(await state()).toEqual(before);
    expect(await progress()).toEqual(expectedProgress(categoryBudget, "80.00"));
  });

  it("serializes two in-flight Archives and writes exactly one DELETE audit", async () => {
    const holder = await pool.connect();
    let pending: Promise<PromiseSettledResult<request.Response>[]> | undefined;
    try {
      await holder.query("BEGIN");
      const { rows: [{ pid }] } = await holder.query<{ pid: number }>("select pg_backend_pid() as pid");
      await holder.query("select id from households where id=$1 for update", [a]);
      pending = Promise.allSettled([write("DELETE"), write("DELETE")]);

      // PostgreSQL can queue the second writer behind the first writer's tuple lock.
      let waitingPids: number[] = [];
      for (let attempt = 0; attempt < 100 && waitingPids.length < 2; attempt++) {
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
          SELECT pid FROM blocked WHERE pid <> $1::int ORDER BY pid
        `, [pid]);
        waitingPids = rows.map(row => row.pid);
        if (waitingPids.length < 2) await setTimeout(50);
      }
      expect(waitingPids, "Both Archive backends must wait behind the fixture household lock").toHaveLength(2);
      // Neither request may acquire a group write lock ahead of the household.
      await holder.query("select id from category_groups where id=$1 for update nowait", [group]);
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
      const results = await pending ?? [];
      for (const result of results) expect(result).toMatchObject({ status: "fulfilled", value: { status: 200 } });
    }

    const after = await state();
    expect(after.groups.find(row => row.id === group)?.isArchived).toBe(true);
    expect(after.audits).toHaveLength(1);
    expect(after.audits[0]).toMatchObject({ action: "DELETE", entityId: group });
    expect(await progress()).toEqual(expectedProgress());
  }, 15_000);
});
