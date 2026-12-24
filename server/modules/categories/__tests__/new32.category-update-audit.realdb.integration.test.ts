import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { auditLogs, budgets, categories, categoryGroups, transactions } from "@shared/schema";
import { db, pool } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { a, actors, app, b, ids, resetAccountsAndMembership, start, stop, type Role } from
  "../../tags/__tests__/completion-r04.tags.fixture";

const localGroup = randomUUID(), foreignGroup = randomUUID();
const localCategory = randomUUID(), foreignCategory = randomUUID();
const categoryIds = [localCategory, foreignCategory];
const trigger = `new32_category_${randomUUID().replaceAll("-", "")}`;

function signed(call: request.Test, role: Role = "member") {
  const actor = actors.get(role)!;
  return call.set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id)
    .set("X-Capital-Household", a);
}

function put(id: string, data: Record<string, unknown>, role: Role = "member") {
  return signed(request(app).put(`/api/categories/${id}`), role).send(data);
}

async function state() {
  return {
    categories: await db.select().from(categories).where(inArray(categories.id, categoryIds)).orderBy(categories.id),
    audits: await db.select().from(auditLogs).where(inArray(auditLogs.entityId, categoryIds)).orderBy(auditLogs.id),
  };
}

async function dropFailure() {
  await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON audit_logs; DROP FUNCTION IF EXISTS ${trigger}()`);
}

async function rejectCategoryAudit(action: "UPDATE" | "DELETE" | "RESTORE") {
  await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.entity_type = 'category' AND NEW.action = '${action}'
        AND NEW.entity_id = '${localCategory}'::uuid THEN
        RAISE EXCEPTION 'Synthetic category audit failure';
      END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
}

describe("NEW-32 category settings and lifecycle audits", () => {
  beforeAll(async () => {
    await start();
    await resetAccountsAndMembership();
    await db.insert(categoryGroups).values([
      { id: localGroup, householdId: a, name: "Local expense group", type: "expense", displayOrder: 1 },
      { id: foreignGroup, householdId: b, name: "Foreign expense group", type: "expense", displayOrder: 1 },
    ]);
  }, 30_000);

  beforeEach(async () => {
    await db.delete(auditLogs).where(inArray(auditLogs.entityId, categoryIds));
    await db.delete(categories).where(inArray(categories.id, categoryIds));
    await db.insert(categories).values([
      { id: localCategory, householdId: a, groupId: localGroup, name: "Local category",
        includeInBudget: true, rolloverStartBalance: "10.00", displayOrder: 1 },
      { id: foreignCategory, householdId: b, groupId: foreignGroup, name: "Foreign category",
        includeInBudget: true, displayOrder: 1 },
    ]);
  });

  afterAll(async () => {
    await dropFailure();
    await db.delete(auditLogs).where(inArray(auditLogs.entityId, categoryIds));
    await stop();
  });

  it("persists one actor-attributed audit for a budget flag change and skips an unchanged repeat", async () => {
    const before = await state();
    expect(before.categories.find(row => row.id === localCategory)?.includeInBudget).toBe(true);
    expect(before.audits).toHaveLength(0);

    const saved = await put(localCategory, { includeInBudget: false }).expect(200);
    expect(saved.body.data.category).toMatchObject({ id: localCategory, includeInBudget: false });
    const posted = await state();
    expect(posted.categories.find(row => row.id === localCategory)?.includeInBudget).toBe(false);
    expect(posted.audits).toHaveLength(1);
    expect(posted.audits[0]).toMatchObject({
      householdId: a, userId: actors.get("member")!.id,
      action: "UPDATE", entityType: "category", entityId: localCategory,
      details: { oldValue: { includeInBudget: true }, newValue: { includeInBudget: false } },
    });

    const repeat = await put(localCategory, {
      includeInBudget: false, groupId: localGroup.toUpperCase(), rolloverStartBalance: "010.0",
    }).expect(200);
    expect(repeat.body.data.category).toEqual(saved.body.data.category);
    expect(await state()).toEqual(posted);
  });

  it("rolls the category back when PostgreSQL refuses its audit insert", async () => {
    const before = await state();
    const previous = before.categories.find(row => row.id === localCategory)!;
    const requested = !previous.includeInBudget;
    await rejectCategoryAudit("UPDATE");
    try {
      const response = await put(localCategory, { includeInBudget: requested });
      expect.soft(response.status).toBe(500);
      expect(await state()).toEqual(before);
    } finally {
      await dropFailure();
    }

    const retried = await put(localCategory, { includeInBudget: requested }).expect(200);
    expect(retried.body.data.category.includeInBudget).toBe(requested);
    const posted = await state();
    expect(posted.categories.find(row => row.id === localCategory)?.includeInBudget).toBe(requested);
    const addedAudits = posted.audits.filter(row => !before.audits.some(prior => prior.id === row.id));
    expect(addedAudits).toHaveLength(1);
    expect(addedAudits[0]).toMatchObject({
      householdId: a, userId: actors.get("member")!.id, entityId: localCategory, action: "UPDATE",
      details: { oldValue: { includeInBudget: previous.includeInBudget }, newValue: { includeInBudget: requested } },
    });
  });

  it("rejects foreign categories, foreign groups and read-only actors without changes or audits", async () => {
    const before = await state();

    await put(foreignCategory, { includeInBudget: false }).expect(404);
    await put(localCategory, { groupId: foreignGroup }).expect(404);
    await put(localCategory, { name: "Read-only change" }, "view_only").expect(403);

    expect(await state()).toEqual(before);
  });

  describe("individual category lifecycle", () => {
    const budgetId = randomUUID();
    const expenseId = randomUUID();
    const transitions = [
      { route: "delete", action: "DELETE", archived: true, repeatStatus: 200 },
      { route: "patch", action: "UPDATE", archived: true, repeatStatus: 409 },
      { route: "restore", action: "RESTORE", archived: false, repeatStatus: 200 },
    ] as const;

    function lifecycle(route: (typeof transitions)[number]["route"], id = localCategory, role: Role = "member") {
      const path = `/api/categories/${id}`;
      if (route === "delete") return signed(request(app).delete(path), role);
      if (route === "patch") return signed(request(app).patch(`${path}/archive`), role);
      return signed(request(app).put(`${path}/restore`), role);
    }

    async function linkedRows() {
      return {
        budgets: await db.select().from(budgets).where(eq(budgets.id, budgetId)),
        expenses: await db.select().from(transactions).where(eq(transactions.id, expenseId)),
      };
    }

    async function expectProgress(archived: boolean) {
      const response = await signed(request(app).get("/api/budgets/progress?year=2026&month=10")).expect(200);
      const rows = (response.body.data as Array<{ id: string }>).filter(row => row.id === budgetId);
      if (archived) {
        expect(rows).toEqual([]);
      } else {
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          id: budgetId, spent: { amount: "20.00", currency: "ZMW" }, remaining: { amount: "80.00", currency: "ZMW" },
        });
      }
    }

    beforeEach(async () => {
      vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-11-15T12:00:00Z"));
      const createdAt = new Date("2026-10-01T00:00:00Z");
      await db.insert(budgets).values({
        id: budgetId, householdId: a, categoryId: localCategory, name: "Category limit",
        amount: "100.00", period: "monthly", currency: "ZMW", createdAt, updatedAt: createdAt,
      });
      await db.insert(transactions).values({
        id: expenseId, householdId: a, accountId: ids.sharedAccount, ownerUserId: actors.get("member")!.id,
        categoryId: localCategory, name: "Linked expense", type: "expense", status: "cleared",
        date: "2026-10-05", amount: "20.00", currency: "ZMW", isPrivate: false, isPending: false, isExcludedFromBudget: false,
      });
    });

    afterEach(async () => {
      vi.restoreAllMocks();
      await db.delete(transactions).where(eq(transactions.id, expenseId));
      await db.delete(budgets).where(eq(budgets.id, budgetId));
    });

    it.each(transitions)("$route changes Progress with its audit and preserves its repeat status", async transition => {
      const { route, action, archived, repeatStatus } = transition;
      await db.update(categories).set({ isArchived: !archived }).where(eq(categories.id, localCategory));
      const before = await state();
      const linked = await linkedRows();
      expect(before.audits).toHaveLength(0);
      expect(linked.budgets).toHaveLength(1);
      expect(linked.expenses).toHaveLength(1);
      await expectProgress(!archived);

      const saved = await lifecycle(route).expect(200);
      expect(saved.body.data.category).toMatchObject({ id: localCategory, isArchived: archived, deletedAt: null });
      const posted = await state();
      expect(posted.categories.find(row => row.id === localCategory)).toMatchObject({ isArchived: archived, deletedAt: null });
      expect(posted.audits).toHaveLength(1);
      expect(posted.audits[0]).toMatchObject({
        householdId: a, userId: actors.get("member")!.id, action, entityType: "category", entityId: localCategory,
      });
      expect(posted.audits[0].details).toEqual({
        name: "Local category", oldValue: { isArchived: !archived }, newValue: { isArchived: archived },
      });
      await expectProgress(archived);

      const repeated = await lifecycle(route).expect(repeatStatus);
      if (repeatStatus === 409) {
        expect(repeated.body.error).toMatchObject({ code: "CONFLICT", message: "Category is already archived" });
      } else {
        expect(repeated.body.data.category).toEqual(saved.body.data.category);
      }
      expect(await state()).toEqual(posted);
      expect(await linkedRows()).toEqual(linked);
    });

    it.each(transitions)("$route rolls back after an audit failure and can be retried", async transition => {
      const { route, action, archived } = transition;
      await db.update(categories).set({ isArchived: !archived }).where(eq(categories.id, localCategory));
      const before = await state();
      const linked = await linkedRows();
      await expectProgress(!archived);
      await rejectCategoryAudit(action);
      try {
        const response = await lifecycle(route);
        expect.soft(response.status).toBe(500);
        expect.soft(await state()).toEqual(before);
        await expectProgress(!archived);
      } finally {
        await dropFailure();
      }

      await lifecycle(route).expect(200);
      const retried = await state();
      expect(retried.audits).toHaveLength(1);
      expect(retried.audits[0]).toMatchObject({ action, entityId: localCategory });
      await expectProgress(archived);
      expect(await linkedRows()).toEqual(linked);
    });

    it("preserves the Settings restore through the general PUT", async () => {
      await db.update(categories).set({ isArchived: true }).where(eq(categories.id, localCategory));
      await expectProgress(true);

      const restored = await put(localCategory, { isArchived: false }).expect(200);
      expect(restored.body.data.category.isArchived).toBe(false);
      await expectProgress(false);
      const posted = await state();
      expect(posted.audits).toHaveLength(1);
      expect(posted.audits[0]).toMatchObject({
        action: "UPDATE", entityId: localCategory,
        details: { oldValue: { isArchived: true }, newValue: { isArchived: false } },
      });
      await put(localCategory, { isArchived: false }).expect(200);
      expect(await state()).toEqual(posted);
    });

    it("refuses foreign categories and read-only actors on all lifecycle routes", async () => {
      const before = await state();
      for (const { route } of transitions) {
        await lifecycle(route, foreignCategory).expect(404);
        await lifecycle(route, localCategory, "view_only").expect(403);
      }
      expect(await state()).toEqual(before);
      await expectProgress(false);
    });
  });
});
