import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import { households, recurringTransactions, transactions, userDisplaySettings, userNotificationPreferences, users } from "@shared/schema";
import { db } from "../../../db";
import { sendEmail } from "../../../services/emailService";
import { sendWeeklyRecapEmail } from "../weekly-recap.email.service";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

/**
 * NEW-34 (RC-09): a recap week is exactly seven household dates, with nothing
 * from the date before it or the date after it, on the household's calendar
 * rather than UTC. The household is eleven hours behind UTC and the clock is
 * pinned where its date is the day before the UTC date, so a UTC-based window
 * would be off by one at both edges. Real HTTP against real Postgres; only
 * SMTP is a stub.
 */
vi.mock("../../../services/emailService", () => ({ sendEmail: vi.fn() }));
const smtp = vi.mocked(sendEmail);

const UTC_MINUS_11 = "Pacific/Pago_Pago"; // No daylight saving: always UTC-11.
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EDGE_AMOUNTS = { before: "1.00", first: "10.00", last: "100.00", after: "1000.00" } as const;
const txIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
const billIds = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];

function addDays(date: string, days: number) {
  const value = new Date(`${date}T00:00:00Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}
const utcDate = (instant: Date) => instant.toISOString().slice(0, 10);
const weekday = (date: string) => new Date(`${date}T00:00:00Z`).getUTCDay();
const owner = () => actors.get("owner")!;
const signed = (path: string) => request(app).get(`/api/weekly-recap${path}`).set("Cookie", owner().cookie);

/**
 * An instant where UTC-11 is still on the previous date: now if it is before
 * 11:00 UTC, else 00:30 UTC on the next date. Either way it is at most 13.5
 * hours after the login, inside the 24-hour session.
 */
function householdBehindUtc() {
  const now = new Date();
  const instant = now.getUTCHours() < 11 ? now : new Date(`${addDays(utcDate(now), 1)}T00:30:00Z`);
  return { instant, local: addDays(utcDate(instant), -1) };
}

/** Pins the clock and starts the household week on the household's own today. */
async function pinHouseholdToday(): Promise<string> {
  const { instant, local } = householdBehindUtc();
  await db.insert(userDisplaySettings).values({ userId: owner().id, firstDayOfWeek: WEEKDAYS[weekday(local)] })
    .onConflictDoUpdate({ target: userDisplaySettings.userId, set: { firstDayOfWeek: WEEKDAYS[weekday(local)] } });
  vi.useFakeTimers({ toFake: ["Date"], now: instant });
  return local;
}

/** One expense on each edge date of the week `from`..`from + 6`, and one just outside each. */
async function seedSpendingEdges(from: string) {
  const dates = [addDays(from, -1), from, addDays(from, 6), addDays(from, 7)];
  const amounts = [EDGE_AMOUNTS.before, EDGE_AMOUNTS.first, EDGE_AMOUNTS.last, EDGE_AMOUNTS.after];
  await db.insert(transactions).values(dates.map((date, index) => ({
    id: txIds[index], householdId: a, accountId: ids.sharedAccount, ownerUserId: owner().id, date,
    name: `NEW34 edge ${index}`, amount: amounts[index], type: "expense" as const, isPrivate: false,
  })));
}

describe("NEW-34 the recap week is exactly seven household dates", () => {
  beforeAll(async () => {
    await start();
    await db.insert(userNotificationPreferences).values({ userId: owner().id, notificationType: "weekly_recap", emailEnabled: true });
  }, 20_000);
  beforeEach(async () => {
    // The bills reference a fixture account, so they go before the accounts do.
    await db.delete(recurringTransactions).where(inArray(recurringTransactions.id, billIds));
    await reset();
    smtp.mockReset();
    smtp.mockResolvedValue(true);
    await db.update(households).set({ aiConsentGiven: true, timeZone: UTC_MINUS_11 }).where(eq(households.id, a));
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(async () => {
    await db.delete(recurringTransactions).where(inArray(recurringTransactions.id, billIds));
    await db.delete(userDisplaySettings).where(eq(userDisplaySettings.userId, owner().id));
    await stop();
  });

  it("counts the in-app week's first and last household dates and neither neighbour", async () => {
    const today = await pinHouseholdToday();
    await seedSpendingEdges(today);

    const response = await signed("").expect(200);

    expect(response.body.data).toMatchObject({ weekStart: today, weekEnd: addDays(today, 6) });
    expect(response.body.data.spending.total).toBe(110);
  });

  it("e-mails the same seven dates of spending for that week", async () => {
    const today = await pinHouseholdToday();
    await seedSpendingEdges(today);
    const [{ email }] = await db.select({ email: users.email }).from(users).where(eq(users.id, owner().id));

    await expect(sendWeeklyRecapEmail(owner().id, a, email, today, addDays(today, 6))).resolves.toBe("sent");

    const html = smtp.mock.calls[0][0].html;
    expect(html).toContain("ZMW 110.00");
    expect(html).not.toContain("ZMW 111.00");
    expect(html).not.toContain("ZMW 1,110.00");
  });

  it("lists the bills due on both edges of a requested later week, whatever the server's clock", async () => {
    const today = await pinHouseholdToday();
    // A week eight to fourteen household dates ahead, inside the upcoming-bills read.
    const from = addDays(today, 8), to = addDays(today, 14);
    const dates = [addDays(from, -1), from, to, addDays(to, 1)];
    await db.insert(recurringTransactions).values(dates.map((nextDueDate, index) => ({
      id: billIds[index], householdId: a, accountId: ids.sharedAccount, name: `NEW34_BILL_${index}`,
      amount: "42.00", type: "expense" as const, frequency: "monthly" as const, startDate: today, nextDueDate,
    })));

    const response = await signed(`?weekStart=${from}&weekEnd=${to}`).expect(200);

    const names = response.body.data.recurring.upcoming.map((bill: { name: string }) => bill.name);
    expect(names).toEqual(["NEW34_BILL_1", "NEW34_BILL_2"]);
  });
});
