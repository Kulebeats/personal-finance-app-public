/**
 * J10: editing a recurring rule's schedule, over real HTTP against real
 * Postgres. The day a rule was created on is stored apart from its next due
 * date, so an edit has to move both; otherwise the bill is posted once on the
 * new day and then returns to the old one.
 */
import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { auditLogs, recurringTransactions, transactions } from "@shared/schema";
import { db } from "../../../db";
import { a, actors, app, ids, resetAccountsAndMembership, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

const endpoint = "/api/recurring";

function signed(method: "post" | "put", path: string) {
  const actor = actors.get("member")!;
  return request(app)[method](path).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
}

/** Adding or detecting a bill in the app stores the day of the month and the weekday it is first due on. */
async function createRule(frequency: string, nextDueDate: string) {
  const due = new Date(`${nextDueDate}T00:00:00Z`);
  const response = await signed("post", endpoint).send({
    accountId: ids.sharedAccount, type: "expense", name: "J10 rent", amount: { amount: "120.00", currency: "ZMW" },
    frequency, nextDueDate, dayOfMonth: due.getUTCDate(), dayOfWeek: due.getUTCDay(),
  }).expect(201);
  return response.body.data.id as string;
}

const edit = (id: string, body: Record<string, unknown>) => signed("put", `${endpoint}/${id}`).send(body).expect(200);

/** The next due date now, then after each of `count` skipped occurrences. */
async function dueDates(id: string, count: number): Promise<string[]> {
  const [rule] = await db.select().from(recurringTransactions).where(eq(recurringTransactions.id, id));
  const dates = [rule.nextDueDate];
  for (let step = 0; step < count; step++) {
    const { body } = await signed("post", `${endpoint}/${id}/skip`).send({ occurrenceDate: dates[step] }).expect(200);
    dates.push(body.data.nextDueDate);
  }
  return dates;
}

describe("J10 editing a recurring rule keeps its new schedule", () => {
  beforeAll(start, 20_000);
  beforeEach(resetAccountsAndMembership);
  afterEach(async () => {
    await db.delete(transactions).where(eq(transactions.householdId, a));
    await db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, a));
  });
  afterAll(stop);

  // 15 January 2027 is a Friday.
  it.each([
    ["a monthly bill to another day", "monthly", { nextDueDate: "2027-02-20" }, ["2027-02-20", "2027-03-20", "2027-04-20"]],
    ["a weekly bill to another weekday", "weekly", { nextDueDate: "2027-01-19" }, ["2027-01-19", "2027-01-26", "2027-02-02"]],
    ["a monthly bill to the last day of a month", "monthly", { nextDueDate: "2027-01-31" }, ["2027-01-31", "2027-02-28", "2027-03-31"]],
    ["a weekly bill to a monthly one on another day", "weekly", { frequency: "monthly", nextDueDate: "2027-02-05" }, ["2027-02-05", "2027-03-05"]],
  ])("moves %s", async (_label, frequency, change, expected) => {
    const id = await createRule(frequency, "2027-01-15");
    await edit(id, change);
    expect(await dueDates(id, expected.length - 1)).toEqual(expected);
  });

  it("moves a bill added together with its first payment", async () => {
    const { body } = await signed("post", `${endpoint}/transaction`).send({
      accountId: ids.sharedAccount, date: "2027-01-15", name: "J10 water", type: "expense",
      amount: { amount: "80.00", currency: "ZMW" }, recurring: { frequency: "monthly" },
    }).expect(201);
    const id = body.data.recurringRule.id as string;
    expect(await dueDates(id, 0)).toEqual(["2027-02-15"]);
    await edit(id, { nextDueDate: "2027-02-20" });
    expect(await dueDates(id, 2)).toEqual(["2027-02-20", "2027-03-20", "2027-04-20"]);
  });

  it("keeps the current due date's day when only the frequency changes", async () => {
    const weekly = await createRule("weekly", "2027-01-15");
    expect(await dueDates(weekly, 2)).toEqual(["2027-01-15", "2027-01-22", "2027-01-29"]);
    await edit(weekly, { frequency: "monthly" });
    expect(await dueDates(weekly, 2)).toEqual(["2027-01-29", "2027-02-28", "2027-03-29"]);

    const monthly = await createRule("monthly", "2027-01-15");
    await dueDates(monthly, 1);
    await edit(monthly, { frequency: "weekly" });
    expect(await dueDates(monthly, 2)).toEqual(["2027-02-15", "2027-02-22", "2027-03-01"]);
  });

  it("keeps a month-end bill on the last day through a short month", async () => {
    const id = await createRule("monthly", "2027-01-31");
    expect(await dueDates(id, 1)).toEqual(["2027-01-31", "2027-02-28"]);
    await edit(id, { name: "J10 rent renamed", nextDueDate: "2027-02-28" });
    expect(await dueDates(id, 1)).toEqual(["2027-02-28", "2027-03-31"]);
    await edit(id, { frequency: "quarterly" });
    expect(await dueDates(id, 2)).toEqual(["2027-03-31", "2027-06-30", "2027-09-30"]);
  });

  it("keeps an explicit day sent with the edit", async () => {
    const id = await createRule("monthly", "2027-01-15");
    await edit(id, { nextDueDate: "2027-02-20", dayOfMonth: 25 });
    expect(await dueDates(id, 1)).toEqual(["2027-02-20", "2027-03-25"]);
  });

  describe("resuming with an edit", () => {
    const utcDay = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);
    const dueDate = async (id: string) =>
      (await db.select().from(recurringTransactions).where(eq(recurringTransactions.id, id)))[0].nextDueDate;
    const missedDatesPaid = async (id: string) => {
      await signed("post", `${endpoint}/process`).set("Content-Type", "application/json").send({}).expect(200);
      const paid = await db.select().from(transactions).where(eq(transactions.recurringTransactionId, id));
      return paid.filter(row => row.date < utcDay(0)).map(row => row.date);
    };

    it("never pays the dates missed while the bill was paused", async () => {
      const id = await createRule("daily", utcDay(-5));
      await signed("post", `${endpoint}/${id}/pause`).expect(200);
      await edit(id, { isPaused: false });
      expect(await dueDate(id) >= utcDay(0)).toBe(true);
      expect(await missedDatesPaid(id)).toEqual([]);
    });

    it("rolls forward on the edited schedule, not the old one", async () => {
      const id = await createRule("daily", utcDay(-20));
      await signed("post", `${endpoint}/${id}/pause`).expect(200);
      await edit(id, { isPaused: false, frequency: "weekly", nextDueDate: utcDay(-10) });
      expect(await dueDate(id)).toBe(utcDay(4));
      expect(await missedDatesPaid(id)).toEqual([]);
    });

    it.each(["resume", "edit"])("refuses to %s from a date too old to roll forward, and leaves the bill paused", async (path) => {
      const id = await createRule("daily", "1990-01-01");
      await signed("post", `${endpoint}/${id}/pause`).expect(200);
      const refused = path === "resume" ? signed("post", `${endpoint}/${id}/resume`) : signed("put", `${endpoint}/${id}`).send({ isPaused: false });
      expect((await refused.expect(409)).body.error.code).toBe("CONFLICT");
      const [rule] = await db.select().from(recurringTransactions).where(eq(recurringTransactions.id, id));
      expect(rule).toMatchObject({ isPaused: true, nextDueDate: "1990-01-01" });
    });
  });

  it("records the old and new dates in the audit row", async () => {
    const id = await createRule("monthly", "2027-01-15");
    await edit(id, { nextDueDate: "2027-02-20", endDate: "2027-06-30" });
    const audits = await db.select().from(auditLogs)
      .where(and(eq(auditLogs.entityType, "recurring_rule"), eq(auditLogs.entityId, id), eq(auditLogs.action, "UPDATE")));
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toMatchObject({
      oldValue: { nextDueDate: "2027-01-15", endDate: null }, newValue: { nextDueDate: "2027-02-20", endDate: "2027-06-30" },
    });
  });
});
