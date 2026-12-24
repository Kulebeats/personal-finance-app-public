/**
 * NEW-05: a card's balance is the debt owed, so an overpaid card (a negative
 * balance) has no debt left to pay down. Real HTTP against real Postgres;
 * synthetic data only.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { accounts, goals, notifications } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";

const zmw = (amount: string) => ({ amount, currency: "ZMW" });

describe("NEW-05 pay-down goals on an overpaid card", () => {
  let owner: SignedHousehold;

  beforeAll(async () => { owner = await createSignedHousehold("new05-card-goal", "ZMW"); }, 30_000);
  afterAll(async () => {
    if (owner) await owner.cleanup(async () => {
      await db.delete(goals).where(eq(goals.householdId, owner.householdId));
      await db.delete(notifications).where(eq(notifications.householdId, owner.householdId));
    });
  });

  const insertCard = (balance: string) => insertAccount(owner, { name: "Synthetic card", type: "credit", isAsset: false, initialBalance: balance, balance });
  async function createPayDown(debtAccountId: string) {
    const created = await request(owner.app).post("/api/goals").set(owner.headers).send({
      name: "Synthetic card payoff", type: "pay_down", goalType: "credit_card", debtAccountId, interestRate: "0.00",
      minimumPayment: zmw("10.00"), monthlyPayment: zmw("20.00"),
    }).expect(201);
    return created.body.data;
  }
  const post = (accountId: string, type: "income" | "expense", amount: string) =>
    request(owner.app).post("/api/transactions").set(owner.headers).send({ accountId, type, amount: zmw(amount),
      date: new Date().toISOString().slice(0, 10), name: "Synthetic card posting", idempotencyKey: randomUUID() }).expect(201);
  const cardBalance = async (id: string) => (await db.select().from(accounts).where(eq(accounts.id, id)))[0].balance;
  const storedGoal = async (id: string) => (await db.select().from(goals).where(eq(goals.id, id)))[0];

  it("starts a goal on an overpaid card with no debt, uncompleted, and counts only what is owed later", async () => {
    const card = await insertCard("-50.00");

    const goal = await createPayDown(card);
    expect(goal).toMatchObject({ originalBalance: zmw("0.00"), currentAmount: zmw("0.00"), status: "on_track", isCompleted: false });
    const detail = await request(owner.app).get(`/api/goals/${goal.id}`).set(owner.headers).expect(200);
    expect(detail.body.data).toMatchObject({ percentComplete: 0, isCompleted: false });

    await post(card, "expense", "80.00");
    expect(await cardBalance(card)).toBe("30.00");
    expect(await storedGoal(goal.id)).toMatchObject({ originalBalance: "0.00", currentAmount: "30.00", isCompleted: false });
  });

  it("completes a goal when its card is overpaid and does not read a purchase from the credit as progress", async () => {
    const card = await insertCard("100.00");
    const goal = await createPayDown(card);
    expect(goal).toMatchObject({ originalBalance: zmw("100.00"), currentAmount: zmw("100.00") });

    await post(card, "income", "150.00");
    expect(await cardBalance(card)).toBe("-50.00");
    expect(await storedGoal(goal.id)).toMatchObject({ currentAmount: "0.00", isCompleted: true });

    await post(card, "expense", "20.00");
    expect(await cardBalance(card)).toBe("-30.00");
    expect(await storedGoal(goal.id)).toMatchObject({ currentAmount: "0.00", isCompleted: true });
  });
});
