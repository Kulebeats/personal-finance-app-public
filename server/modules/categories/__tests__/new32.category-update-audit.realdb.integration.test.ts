import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, categories, categoryGroups } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, b, start, stop, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

const localGroup = randomUUID(), foreignGroup = randomUUID();
const localCategory = randomUUID(), foreignCategory = randomUUID();
const categoryIds = [localCategory, foreignCategory];
const trigger = `new32_category_${randomUUID().replaceAll("-", "")}`;

function put(id: string, data: Record<string, unknown>, role: Role = "member") {
  const actor = actors.get(role)!;
  return request(app).put(`/api/categories/${id}`)
    .set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id)
    .set("X-Capital-Household", a)
    .send(data);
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

describe("NEW-32 category settings update audit", () => {
  beforeAll(async () => {
    await start();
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
    await pool.query(`CREATE FUNCTION ${trigger}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.entity_type = 'category' AND NEW.action = 'UPDATE'
          AND NEW.entity_id = '${localCategory}'::uuid THEN
          RAISE EXCEPTION 'Synthetic category update audit failure';
        END IF;
        RETURN NEW;
      END $$;
      CREATE TRIGGER ${trigger} BEFORE INSERT ON audit_logs FOR EACH ROW EXECUTE FUNCTION ${trigger}()`);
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
});
