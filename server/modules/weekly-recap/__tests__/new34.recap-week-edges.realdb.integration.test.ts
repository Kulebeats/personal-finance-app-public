import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { eq, inArray } from "drizzle-orm";
import request from "supertest";
import {
  households, notificationDeliveries, recurringTransactions, transactions, userDisplaySettings, userNotificationPreferences, users,
} from "@shared/schema";
import { db } from "../../../db";
import { sendEmail } from "../../../services/emailService";
import { patchWeeklyRecapSettings } from "../../../repositories/UserDisplayPreferences";
import { processWeeklyRecapEmails } from "../weekly-recap.email.service";
import { a, actors, app, ids, reset, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";

/**
 * NEW-34 (RC-09): a recap week is exactly seven household dates, with nothing
 * from the date before it or the date after it, on the household's calendar
 * rather than UTC. The household is eleven hours behind UTC and the clock is
 * pinned where its date (H) is the day before the UTC date (H + 1). Each case
 * is set up so that a recap reading the UTC date picks a different week from
 * the household's. Real HTTP against real Postgres; only SMTP is a stub.
 */
vi.mock("../../../services/emailService", () => ({ sendEmail: vi.fn() }));
const smtp = vi.mocked(sendEmail);

const UTC_MINUS_11 = "Pacific/Pago_Pago"; // No daylight saving: always UTC-11.
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EDGE_AMOUNTS = ["1.00", "10.00", "100.00", "1000.00"] as const; // before, first, last, after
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
 * Pins the clock where UTC-11 is still on the previous date: now if it is
 * before 11:00 UTC, else 00:30 UTC on the next date. Either way it is at most
 * 13.5 hours after the login, inside the 24-hour session. Returns the
 * household's today; the UTC date is the day after it.
 */
function pinHouseholdBehindUtc(): string {
  const now = new Date();
  const instant = now.getUTCHours() < 11 ? now : new Date(`${addDays(utcDate(now), 1)}T00:30:00Z`);
  vi.useFakeTimers({ toFake: ["Date"], now: instant });
  return addDays(utcDate(instant), -1);
}

async function setFirstDay(date: string) {
  const firstDayOfWeek = WEEKDAYS[weekday(date)];
  await db.insert(userDisplaySettings).values({ userId: owner().id, firstDayOfWeek })
    .onConflictDoUpdate({ target: userDisplaySettings.userId, set: { firstDayOfWeek } });
}

/** One expense on each edge date of the week `from`..`from + 6`, and one just outside each. */
async function seedSpendingEdges(from: string) {
  const dates = [addDays(from, -1), from, addDays(from, 6), addDays(from, 7)];
  await db.insert(transactions).values(dates.map((date, index) => ({
    id: txIds[index], householdId: a, accountId: ids.sharedAccount, ownerUserId: owner().id, date,
    name: `NEW34 edge ${index}`, amount: EDGE_AMOUNTS[index], currency: "ZMW", type: "expense" as const, isPrivate: false,
  })));
}

/** One bill due on each date, named NEW34_BILL_<index>. */
async function seedBills(today: string, dates: string[]) {
  await db.insert(recurringTransactions).values(dates.map((nextDueDate, index) => ({
    id: billIds[index], householdId: a, accountId: ids.sharedAccount, name: `NEW34_BILL_${index}`,
    amount: "42.00", type: "expense" as const, frequency: "monthly" as const, startDate: today, nextDueDate,
  })));
}

async function upcomingBillNames(from: string, to: string): Promise<string[]> {
  const response = await signed(`?weekStart=${from}&weekEnd=${to}`).expect(200);
  return response.body.data.upcomingBills.upcoming.map((bill: { name: string }) => bill.name);
}

describe("NEW-34 the recap week is exactly seven household dates", () => {
  beforeAll(async () => {
    await start();
    await db.insert(userNotificationPreferences).values({ userId: owner().id, notificationType: "weekly_recap", emailEnabled: true });
  }, 20_000);
  beforeEach(async () => {
    // The bills reference a fixture account, so they go before the accounts do.
    await db.delete(recurringTransactions).where(inArray(recurringTransactions.id, billIds));
    await db.delete(notificationDeliveries).where(eq(notificationDeliveries.userId, owner().id));
    await reset();
    smtp.mockReset();
    smtp.mockResolvedValue(true);
    await db.update(households).set({ aiConsentGiven: true, timeZone: UTC_MINUS_11 }).where(eq(households.id, a));
  });
  afterEach(() => { vi.useRealTimers(); });
  afterAll(async () => {
    await db.delete(recurringTransactions).where(inArray(recurringTransactions.id, billIds));
    await db.delete(notificationDeliveries).where(eq(notificationDeliveries.userId, owner().id));
    await db.delete(userDisplaySettings).where(eq(userDisplaySettings.userId, owner().id));
    await stop();
  });

  it("counts the in-app week's first and last household dates and neither neighbour", async () => {
    const today = pinHouseholdBehindUtc();
    // The week starts on the UTC date's weekday, so the household week ends on
    // the household's today (H - 6 .. H) and the UTC date opens the next one.
    await setFirstDay(addDays(today, 1));
    await seedSpendingEdges(addDays(today, -6));

    const response = await signed("").expect(200);

    expect(response.body.data).toMatchObject({ weekStart: addDays(today, -6), weekEnd: today });
    expect(response.body.data.spending.total).toBe(110);
  });

  it("e-mails the household's last complete week on its recap day, all seven dates and no neighbour", async () => {
    const today = pinHouseholdBehindUtc();
    // Today is the recap day on the household calendar; on the UTC date it is not.
    await patchWeeklyRecapSettings(owner().id, { dayOfWeek: weekday(today) });
    await seedSpendingEdges(addDays(today, -7));
    const [{ email }] = await db.select({ email: users.email }).from(users).where(eq(users.id, owner().id));

    await processWeeklyRecapEmails();

    const sent = smtp.mock.calls.map(([message]) => message).filter((message) => message.to === email);
    expect(sent).toHaveLength(1);
    expect(sent[0].subject).toContain(`(${addDays(today, -7)} to ${addDays(today, -1)})`);
    // Intl's currency format puts a no-break space (U+00A0) between the code and the amount.
    const html = sent[0].html.replace(/\u00a0/g, " ");
    expect(html).toContain("ZMW 110.00");
    expect(html).not.toContain("ZMW 111.00");
    expect(html).not.toContain("ZMW 1,110.00");
  });

  it("lists the bills due on both edges of a requested later week, whatever the server's clock", async () => {
    const today = pinHouseholdBehindUtc();
    // A week eight to fourteen household dates ahead.
    const from = addDays(today, 8), to = addDays(today, 14);
    await seedBills(today, [addDays(from, -1), from, to, addDays(to, 1)]);

    expect(await upcomingBillNames(from, to)).toEqual(["NEW34_BILL_1", "NEW34_BILL_2"]);
  });

  it("leaves out the bill due the day after this week, though the seven-day read reaches it", async () => {
    const today = pinHouseholdBehindUtc();
    // The read covers today .. today + 7 (and overdue bills); the week is today .. today + 6.
    const from = today, to = addDays(today, 6);
    await seedBills(today, [addDays(from, -1), from, to, addDays(to, 1)]);

    expect(await upcomingBillNames(from, to)).toEqual(["NEW34_BILL_1", "NEW34_BILL_2"]);
  });
});
