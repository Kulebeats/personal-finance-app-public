import request from "supertest";
import { and, eq } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { accountBalanceSnapshots, accounts, auditLogs, households, transactions } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";

let fixture: SignedHousehold;
let accountId: string;

function path(suffix = "") {
  return "/api/accounts/" + accountId + "/balance-history" + suffix;
}

function importRows(data: { date: string; amount: string }[]) {
  return request(fixture.app).post(path("/import")).set(fixture.headers).send({ data });
}

function chart(dateRange: string) {
  return request(fixture.app).get(path()).set(fixture.headers).query({ dateRange });
}

function download() {
  return request(fixture.app).get(path("/export")).set(fixture.headers);
}

async function setZone(timeZone: string | null) {
  await db.update(households).set({ timeZone }).where(eq(households.id, fixture.householdId));
}

function savedRows() {
  return db.select({ date: accountBalanceSnapshots.date, balance: accountBalanceSnapshots.balance })
    .from(accountBalanceSnapshots).where(eq(accountBalanceSnapshots.accountId, accountId))
    .orderBy(accountBalanceSnapshots.date);
}

function savedAudits() {
  return db.select().from(auditLogs).where(and(eq(auditLogs.userId, fixture.userId), eq(auditLogs.entityId, accountId)))
    .orderBy(auditLogs.id);
}

describe("NEW-15 signed account balance-history import, chart and CSV use the same calendar", () => {
  beforeAll(async () => { fixture = await createSignedHousehold("new15-balance-history", "ZMW"); }, 30_000);
  beforeEach(async () => { accountId = await insertAccount(fixture); });
  afterEach(() => { vi.restoreAllMocks(); });
  afterAll(async () => { if (fixture) await fixture.cleanup(); });

  it("round-trips the Lusaka day while UTC is still in the previous year", async () => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-12-31T22:30:00Z"));
    await setZone("Africa/Lusaka");

    expect((await chart("ytd").expect(200)).body.data).toEqual([{ date: "2027-01-01", balance: 100 }]);
    const imported = await importRows([
      { date: "2026-12-24", amount: "125.25" },
      { date: "2026-12-25", amount: "130.25" },
      { date: "2026-12-31", amount: "140.25" },
      { date: "2027-01-01", amount: "150.75" },
    ]).expect(200);
    expect(imported.body.data).toEqual({ imported: 4 });
    const rows = [
      { date: "2026-12-24", balance: "125.25" },
      { date: "2026-12-25", balance: "130.25" },
      { date: "2026-12-31", balance: "140.25" },
      { date: "2027-01-01", balance: "150.75" },
    ];
    expect(await savedRows()).toEqual(rows);

    expect((await chart("ytd").expect(200)).body.data).toEqual([{ date: "2027-01-01", balance: 150.75 }]);
    expect((await chart("1w").expect(200)).body.data).toEqual([
      { date: "2026-12-25", balance: 130.25 }, { date: "2026-12-31", balance: 140.25 },
      { date: "2027-01-01", balance: 150.75 },
    ]);
    expect((await chart("all").expect(200)).body.data).toEqual([
      { date: "2026-12-24", balance: 125.25 }, { date: "2026-12-25", balance: 130.25 },
      { date: "2026-12-31", balance: 140.25 }, { date: "2027-01-01", balance: 150.75 },
    ]);

    const csv = await download().expect(200);
    expect(csv.text).toBe("Date,Amount\n2026-12-24,125.25\n2026-12-25,130.25\n2026-12-31,140.25\n2027-01-01,150.75");
    expect(await savedAudits()).toEqual(expect.arrayContaining([
      expect.objectContaining({ entityType: "balance_history_import", action: "CREATE" }),
      expect.objectContaining({ householdId: null, entityType: "data_export", action: "PROCESS",
        details: { exportType: "account_balance_history", fileFormat: "csv", recordCount: 4 } }),
    ]));
    expect(await savedAudits()).toHaveLength(2);
    expect(await savedRows()).toEqual(rows);
    expect(await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, accountId)))
      .toEqual([{ balance: "100.00" }]);
    expect(await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.accountId, accountId))).toEqual([]);
  });

  it("uses imported pre-2000 history for the all chart and CSV", async () => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2027-01-01T00:30:00Z"));
    await setZone("America/Los_Angeles");
    const currentOnly = [{ date: "2026-12-31", balance: 100 }];
    expect((await chart("all").expect(200)).body.data).toEqual(currentOnly);

    const imported = await importRows([
      { date: "1999-12-31", amount: "75.25" },
      { date: "0001-01-01", amount: "25.75" },
    ]).expect(200);
    expect(imported.body.data).toEqual({ imported: 2 });
    expect(await savedRows()).toEqual([
      { date: "0001-01-01", balance: "25.75" }, { date: "1999-12-31", balance: "75.25" },
    ]);
    expect.soft((await chart("all").expect(200)).body.data).toEqual([
      { date: "0001-01-01", balance: 25.75 }, { date: "1999-12-31", balance: 75.25 },
    ]);
    expect((await chart("1m").expect(200)).body.data).toEqual(currentOnly);
    expect.soft((await download().expect(200)).text).toBe("Date,Amount\n0001-01-01,25.75\n1999-12-31,75.25");
    const audits = await savedAudits();
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ householdId: fixture.householdId, entityType: "balance_history_import", action: "CREATE" }),
      expect.objectContaining({ householdId: null, entityType: "data_export", action: "PROCESS",
        details: { exportType: "account_balance_history", fileFormat: "csv", recordCount: 2 } }),
    ]));
  });

  it("exports mixed older and newer history in order through the household day", async () => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2027-01-01T00:30:00Z"));
    await setZone("America/Los_Angeles");
    const imported = await importRows([
      { date: "2026-12-31", amount: "140.25" },
      { date: "1999-12-31", amount: "75.25" },
      { date: "2026-12-24", amount: "125.25" },
      { date: "2000-01-01", amount: "85.25" },
    ]).expect(200);
    expect(imported.body.data).toEqual({ imported: 4 });
    await db.insert(accountBalanceSnapshots).values({ accountId, date: "2027-01-01", balance: "999.00" });
    const rows = [
      { date: "1999-12-31", balance: "75.25" }, { date: "2000-01-01", balance: "85.25" },
      { date: "2026-12-24", balance: "125.25" }, { date: "2026-12-31", balance: "140.25" },
      { date: "2027-01-01", balance: "999.00" },
    ];
    expect(await savedRows()).toEqual(rows);

    expect.soft((await chart("all").expect(200)).body.data).toEqual([
      { date: "1999-12-31", balance: 75.25 }, { date: "2000-01-01", balance: 85.25 },
      { date: "2026-12-24", balance: 125.25 }, { date: "2026-12-31", balance: 140.25 },
    ]);
    expect((await chart("1w").expect(200)).body.data).toEqual([
      { date: "2026-12-24", balance: 125.25 }, { date: "2026-12-31", balance: 140.25 },
    ]);
    expect.soft((await download().expect(200)).text)
      .toBe("Date,Amount\n1999-12-31,75.25\n2000-01-01,85.25\n2026-12-24,125.25\n2026-12-31,140.25");

    const audits = await savedAudits();
    expect(audits).toHaveLength(2);
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ householdId: fixture.householdId, entityType: "balance_history_import", action: "CREATE" }),
      expect.objectContaining({ householdId: null, entityType: "data_export", action: "PROCESS",
        details: { exportType: "account_balance_history", fileFormat: "csv", recordCount: 4 } }),
    ]));
    expect(await savedRows()).toEqual(rows);
    expect(await db.select({ balance: accounts.balance }).from(accounts).where(eq(accounts.id, accountId)))
      .toEqual([{ balance: "100.00" }]);
    expect(await db.select({ id: transactions.id }).from(transactions).where(eq(transactions.accountId, accountId))).toEqual([]);
  });

  it("refuses the next Los Angeles day even after UTC advances and leaves a seeded UTC-date snapshot intact", async () => {
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2027-01-01T00:30:00Z"));
    await setZone("America/Los_Angeles");
    await db.insert(accountBalanceSnapshots).values({ accountId, date: "2027-01-01", balance: "999.00" });
    const before = await savedRows();

    const rejected = await importRows([
      { date: "2026-12-31", amount: "140.25" }, { date: "2027-01-01", amount: "150.75" },
    ]).expect(400);
    expect(rejected.body.error).toMatchObject({ code: "VALIDATION_ERROR", fields: [expect.objectContaining({ field: "dates" })] });
    expect(await savedRows()).toEqual(before);
    expect(await savedAudits()).toEqual([]);

    await importRows([{ date: "2026-12-31", amount: "140.25" }]).expect(200);
    expect((await chart("ytd").expect(200)).body.data).toEqual([{ date: "2026-12-31", balance: 140.25 }]);
    expect((await download().expect(200)).text).toBe("Date,Amount\n2026-12-31,140.25");

    clock.mockReturnValue(new Date("2027-01-01T08:00:00Z"));
    expect((await chart("ytd").expect(200)).body.data).toEqual([{ date: "2027-01-01", balance: 999 }]);
    expect((await download().expect(200)).text).toBe("Date,Amount\n2026-12-31,140.25\n2027-01-01,999");
    expect(await savedRows()).toEqual([{ date: "2026-12-31", balance: "140.25" }, ...before]);
  });

  it.each([null, "Invalid/Legacy_Zone"])("retains the UTC cutoff for stored zone %s", async zone => {
    vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2026-12-31T22:30:00Z"));
    await setZone(zone);

    await importRows([{ date: "2027-01-01", amount: "150.75" }]).expect(400);
    expect(await savedRows()).toEqual([]);
    expect(await savedAudits()).toEqual([]);

    await importRows([{ date: "2026-12-31", amount: "140.25" }]).expect(200);
    expect((await chart("ytd").expect(200)).body.data).toEqual([{ date: "2026-12-31", balance: 140.25 }]);
    expect((await download().expect(200)).text).toBe("Date,Amount\n2026-12-31,140.25");
  });
});
