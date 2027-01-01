import { randomUUID } from "node:crypto";
import { inArray } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { budgets } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

// A household that changed its currency keeps its older budgets in the old one.
const dollarsFrom = randomUUID(), dollarsTo = randomUUID(), kwacha = randomUUID();
const budgetIds = [dollarsFrom, dollarsTo, kwacha];

const move = (toBudgetId: string, currency: string, scope: Record<string, unknown> = {}) => request(app).post("/api/budgets/move")
  .set("Cookie", actors.get("member")!.cookie)
  .set("X-Capital-Subject", actors.get("member")!.id).set("X-Capital-Household", a)
  .send({ fromBudgetId: dollarsFrom, toBudgetId, amount: { amount: "10.00", currency }, year: 2026, month: 10, ...scope });
const periods = async () => (await pool.query(`SELECT b.name, p.start_date::text AS month, p.budget_amount AS amount, p.currency
  FROM budget_periods p JOIN budgets b ON b.id = p.budget_id WHERE b.id = ANY($1::uuid[]) ORDER BY b.name, p.start_date`, [budgetIds])).rows;
const audits = async () => (await pool.query(
  "SELECT details FROM audit_logs WHERE household_id=$1 AND action='TRANSFER' AND entity_type='budget' ORDER BY created_at", [a])).rows;

describe("moving budget money keeps each amount in its own currency", () => {
  beforeAll(start, 30_000);
  beforeEach(async () => {
    await db.delete(budgets).where(inArray(budgets.id, budgetIds));
    await pool.query("DELETE FROM audit_logs WHERE household_id=$1", [a]);
    await db.insert(budgets).values([
      { id: dollarsFrom, householdId: a, name: "A dollars from", amount: "70.00", currency: "USD" },
      { id: dollarsTo, householdId: a, name: "B dollars to", amount: "30.00", currency: "USD" },
      { id: kwacha, householdId: a, name: "C kwacha", amount: "300.00", currency: "ZMW" },
    ]);
  });
  afterAll(async () => { await db.delete(budgets).where(inArray(budgets.id, budgetIds)); await stop(); });

  it("creates the moved months in the budgets' currency and audits it", async () => {
    expect((await move(dollarsTo, "USD", { applyScope: "all_future", months: 2 })).status).toBe(200);
    expect(await periods()).toEqual([
      { name: "A dollars from", month: "2026-10-01", amount: "60.00", currency: "USD" },
      { name: "A dollars from", month: "2026-11-01", amount: "60.00", currency: "USD" },
      { name: "B dollars to", month: "2026-10-01", amount: "40.00", currency: "USD" },
      { name: "B dollars to", month: "2026-11-01", amount: "40.00", currency: "USD" },
    ]);
    expect((await audits()).map(row => row.details)).toEqual([expect.objectContaining({
      toBudgetId: dollarsTo, amount: "10.00", currency: "USD", year: 2026, month: 10, applyScope: "all_future", months: 2 })]);
  });

  it.each([
    ["the two budgets differ", kwacha, "USD"],
    ["the amount is not in the budgets' currency", dollarsTo, "ZMW"],
  ])("refuses and writes nothing when %s", async (_case, toBudgetId, currency) => {
    const refused = await move(toBudgetId, currency);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toMatch(/currenc/i);
    expect(await periods()).toEqual([]);
    expect(await audits()).toEqual([]);
  });
});
