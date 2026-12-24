/**
 * OPS-006: the in-app recap's bills carry their proven currency, whatever the
 * viewer's display currency, and are totalled only when every one is proven.
 * The old `recurring` field stays safe and honest for tabs opened before
 * `upcomingBills` existed.
 * Real signed HTTP against real Postgres; synthetic data only.
 */
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { recurringTransactions, userDisplaySettings } from "@shared/schema";
import type { WeeklyRecapData } from "@shared/weekly-recap";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";

/**
 * What a tab opened before `upcomingBills` does with a response: with no
 * `recurring` it hides the figures; otherwise it formats totalAmount and every
 * amount as numbers in the viewer's display currency, and a null there throws.
 */
function readAsOldTab({ recurring }: Pick<WeeklyRecapData, "recurring">) {
  if (!recurring) return "figures hidden";
  const printed = [recurring.totalAmount, ...recurring.upcoming.map(bill => bill.amount)];
  for (const amount of printed) expect(amount).toEqual(expect.any(Number));
  for (const bill of recurring.upcoming) expect(bill).toMatchObject({ name: expect.any(String), dueDate: expect.any(String) });
  return printed;
}

function day(offset: number) {
  const value = new Date();
  value.setUTCDate(value.getUTCDate() + offset);
  return value.toISOString().slice(0, 10);
}

describe("OPS-006 in-app recap bill currency", () => {
  let reader: SignedHousehold;
  let accountId: string;
  const clearRules = () => db.delete(recurringTransactions).where(eq(recurringTransactions.householdId, reader.householdId));

  beforeAll(async () => {
    reader = await createSignedHousehold("ops006-bills", "ZMW");
    accountId = await insertAccount(reader);
  }, 30_000);
  beforeEach(() => setDisplayCurrency("USD"));
  afterEach(clearRules);
  afterAll(async () => {
    if (reader) await reader.cleanup(async () => {
      await clearRules();
      await db.delete(userDisplaySettings).where(eq(userDisplaySettings.userId, reader.userId));
    });
  });

  async function setDisplayCurrency(currency: string) {
    await db.insert(userDisplaySettings).values({ userId: reader.userId, currency })
      .onConflictDoUpdate({ target: userDisplaySettings.userId, set: { currency } });
  }
  /** A legacy row: nothing in its history records the currency. */
  async function addUnprovenBill(name: string, amount: string): Promise<void> {
    await db.insert(recurringTransactions).values({ householdId: reader.householdId, accountId, name, amount,
      type: "expense", frequency: "monthly", startDate: day(-7), nextDueDate: day(4) });
  }

  /** The signed form states the currency, which is what proves it. */
  const addProvenBill = (name: string, amount: string, amountType: "fixed" | "variable", type: "expense" | "income" = "expense") =>
    request(reader.app).post("/api/recurring").set(reader.headers).send({
      accountId, name, type, amount: { amount, currency: "ZMW" }, amountType,
      frequency: "monthly", startDate: day(-7), nextDueDate: day(3),
    }).expect(201);

  async function readRecap(): Promise<WeeklyRecapData> {
    const response = await request(reader.app).get(`/api/weekly-recap?weekStart=${day(0)}&weekEnd=${day(6)}`)
      .set(reader.headers).expect(200);
    return response.body.data;
  }
  const readBills = async () => (await readRecap()).upcomingBills!;

  it("returns ZMW bills and an exact ZMW total to a viewer whose display currency is USD", async () => {
    await addProvenBill("Synthetic power", "250.10", "fixed");
    await addProvenBill("Synthetic water", "75.20", "variable");

    const recurring = await readBills();

    expect(recurring.upcoming).toHaveLength(2);
    expect(recurring.upcoming).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "Synthetic power", amount: 250.1, amountMoney: { amount: "250.10", currency: "ZMW" }, amountType: "fixed" }),
      expect.objectContaining({ name: "Synthetic water", amount: 75.2, amountMoney: { amount: "75.20", currency: "ZMW" }, amountType: "variable" }),
    ]));
    expect(recurring).toMatchObject({ count: 2,
      totalMoney: { amount: "325.30", currency: "ZMW" }, totalIsEstimate: true });
  });

  it("leaves a salary due in the same week out of the bills and their total", async () => {
    await addProvenBill("Synthetic power", "250.10", "fixed");
    await addProvenBill("Synthetic salary", "9000.00", "fixed", "income");

    const recurring = await readBills();

    expect(recurring.upcoming.map(bill => bill.name)).toEqual(["Synthetic power"]);
    expect(recurring).toMatchObject({ count: 1, totalMoney: { amount: "250.10", currency: "ZMW" } });
  });

  it("states an unproven bill's currency as unknown and withholds the total", async () => {
    await addProvenBill("Synthetic power", "250.10", "fixed");
    await addUnprovenBill("Synthetic legacy rent", "1200.00");

    const recurring = await readBills();

    expect(recurring.upcoming.map(({ name, amount, amountMoney }) => ({ name, amount, amountMoney }))).toEqual([
      { name: "Synthetic power", amount: 250.1, amountMoney: { amount: "250.10", currency: "ZMW" } },
      { name: "Synthetic legacy rent", amount: 1200, amountMoney: null },
    ]);
    expect(recurring).toMatchObject({ count: 2, totalMoney: null, totalUnavailableReason: "CURRENCY_UNRECORDED" });
  });

  it("gives an old tab the bills and total when they are proven in its display currency", async () => {
    await setDisplayCurrency("ZMW");
    await addProvenBill("Synthetic power", "250.10", "fixed");

    const recap = await readRecap();

    expect(recap.upcomingBills).toMatchObject({ count: 1, totalMoney: { amount: "250.10", currency: "ZMW" } });
    expect(recap.recurring).toEqual({
      upcoming: [{ id: expect.any(String), name: "Synthetic power", amount: 250.1, dueDate: day(3), frequency: "monthly" }],
      count: 1, totalAmount: 250.1,
    });
    expect(readAsOldTab(recap)).toEqual([250.1, 250.1]);
  });

  it.each([
    ["an unproven bill", "ZMW", () => addUnprovenBill("Synthetic legacy rent", "1200.00")],
    ["bills proven in another currency than it would print", "USD", () => Promise.resolve()],
  ])("hides an old tab's figures for %s while the new field stays complete", async (_case, displayCurrency, addOther) => {
    await setDisplayCurrency(displayCurrency);
    await addProvenBill("Synthetic power", "250.10", "fixed");
    await addOther();

    const recap = await readRecap();

    expect(recap.recurring).toBeNull();
    expect(readAsOldTab(recap)).toBe("figures hidden");
    expect(recap.upcomingBills?.upcoming[0]).toMatchObject({ name: "Synthetic power", amountMoney: { amount: "250.10", currency: "ZMW" } });
  });

  it("still gives an old tab a plain zero when no bill is due", async () => {
    const recap = await readRecap();

    expect(recap.upcomingBills).toEqual({ upcoming: [], count: 0, totalMoney: null });
    expect(readAsOldTab(recap)).toEqual([0]);
  });
});
