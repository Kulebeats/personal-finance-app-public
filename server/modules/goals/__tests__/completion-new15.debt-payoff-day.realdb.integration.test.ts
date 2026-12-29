import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import request from "supertest";
import { expect, it, vi } from "vitest";
import { households } from "@shared/schema";
import { createSignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

it("NEW-15 dates a signed debt strategy from the household's own day", async () => {
  const actor = await createSignedHousehold("new15-debt-payoff", "ZMW");
  const clock = vi.spyOn(calendarClock, "now");
  try {
    await db.update(households).set({ timeZone: "Africa/Lusaka" }).where(eq(households.id, actor.householdId));
    const debtId = randomUUID();
    const payoffDate = async (now: string) => {
      clock.mockReturnValue(new Date(now));
      const response = await request(actor.app).post("/api/goals/debt-strategy").set(actor.headers)
        .send({ method: "snowball", debts: [{ id: debtId, balance: 200, rate: 0, minPayment: 100 }] }).expect(200);
      expect(response.body.data).toEqual([{ debtId, payoffOrder: 1, payoffDate: expect.any(String) }]);
      return response.body.data[0].payoffDate;
    };

    expect(await payoffDate("2026-01-30T21:59:59.999Z")).toBe("2026-03-30");
    expect(await payoffDate("2026-01-30T22:00:00.000Z")).toBe("2026-03-31"); // 31 January in Lusaka
  } finally {
    clock.mockRestore();
    await actor.cleanup();
  }
}, 30_000);
