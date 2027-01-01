import { randomUUID } from "node:crypto";
import { eq, inArray, or } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { accounts, auditLogs, grzTBills, householdMembers, households, users } from "@shared/schema";
import { db } from "../../../db";
import { calendarClock } from "../../../services/householdCalendarToday";
import { processTBillMaturities } from "../../../services/investment/processTBillMaturities";
import { eraseAccount } from "../settings.account-deletion.service";

const maturityDate = "2025-04-02";
const timeZone = "Africa/Lusaka";

function actor() {
  const id = randomUUID();
  // The service test has no login or delivery. Give each fixture its own unusable credential.
  return { id, email: `new32-${id}@example.com`, username: `new32-${id}`, passwordHash: `fixture-${id}` };
}

function fixture() {
  return { householdId: randomUUID(), accountId: randomUUID(), billId: randomUUID(), owner: actor() };
}

type Fixture = ReturnType<typeof fixture>;

function readMembership(householdId: string) {
  return db.select({ userId: householdMembers.userId, role: householdMembers.role })
    .from(householdMembers).where(eq(householdMembers.householdId, householdId));
}

async function readFixture({ accountId, billId }: Fixture) {
  const [account, bill, audit] = await Promise.all([
    db.select().from(accounts).where(eq(accounts.id, accountId)),
    db.select().from(grzTBills).where(eq(grzTBills.id, billId)),
    db.select().from(auditLogs).where(eq(auditLogs.entityId, billId)),
  ]);
  return { account, bill, audit };
}

function expectMaturity(snapshot: Awaited<ReturnType<typeof readFixture>>, seed: Fixture,
  netProceeds: string, withholdingTax: string) {
  expect(snapshot.bill).toMatchObject([{
    id: seed.billId, householdId: seed.householdId, accountId: seed.accountId,
    status: "awaiting_receipt", maturedDate: maturityDate,
    maturityNetProceeds: netProceeds, maturityWithholdingTax: withholdingTax,
    maturityInvestmentTxId: null, maturityIncomeTxId: null, settlementCashTransactionId: null,
  }]);
  expect(snapshot.audit).toEqual([expect.objectContaining({
    id: expect.any(String), entityId: seed.billId, entityType: "grz_tbill", action: "PROCESS",
    userId: null, householdId: null,
    details: { actor: "system", trigger: "tbill_maturity", status: "awaiting_receipt", netProceeds, withholdingTax },
  })]);
}

it("retains a real private maturity audit while its owner remains and erases it with the last member", async () => {
  const home = fixture();
  const other = fixture();
  const peer = actor();
  const householdIds = [home.householdId, other.householdId];
  const billIds = [home.billId, other.billId];
  const userIds = [home.owner.id, other.owner.id, peer.id];

  // Use the supported no-log test mode. No fixture has files, exports or provider work to dispatch.
  vi.stubEnv("AUTHORITY_LOG_DIR", "");
  try {
    await db.transaction(async tx => {
      await tx.insert(users).values([home.owner, other.owner, peer]);
      await tx.insert(households).values(householdIds.map(id => ({
        id, name: `Synthetic NEW-32 ${id}`, timeZone, currency: "ZMW",
      })));
      await tx.insert(householdMembers).values([
        { householdId: home.householdId, userId: home.owner.id, role: "owner" },
        { householdId: home.householdId, userId: peer.id, role: "member" },
        { householdId: other.householdId, userId: other.owner.id, role: "owner" },
      ]);
      await tx.insert(accounts).values([home, other].map(seed => ({
        id: seed.accountId, householdId: seed.householdId, ownerUserId: seed.owner.id,
        name: "Private Treasury custody", type: "investment" as const, isAsset: true, isPrivate: true,
        currency: "ZMW", balance: "0.00",
      })));
      await tx.insert(grzTBills).values([
        { id: home.billId, householdId: home.householdId, accountId: home.accountId,
          tbillName: "Private bill", tenorDays: 91, faceValue: "100.00", purchasePrice: "98.00",
          purchaseDate: "2025-01-01", maturityDate, status: "active" },
        { id: other.billId, householdId: other.householdId, accountId: other.accountId,
          tbillName: "Bystander private bill", tenorDays: 91, faceValue: "200.00", purchasePrice: "190.00",
          purchaseDate: "2025-01-01", maturityDate, status: "active" },
      ]);
    });

    // It is already April 2 in Lusaka while UTC still reads April 1.
    const clock = vi.spyOn(calendarClock, "now").mockReturnValue(new Date("2025-04-01T22:30:00Z"));
    // Scope discovery before the worker sees any candidates. Its locks, date check,
    // mutation and audit are real, including the status recheck on rediscovery.
    const scan = db.query.grzTBills.findMany.bind(db.query.grzTBills);
    const discovery = vi.spyOn(db.query.grzTBills, "findMany")
      .mockImplementation(() => scan({ where: inArray(grzTBills.id, billIds) }));

    const [beforeHome, beforeOther] = await Promise.all([readFixture(home), readFixture(other)]);
    for (const [seed, before] of [[home, beforeHome], [other, beforeOther]] as const) {
      expect(before.account).toMatchObject([{ id: seed.accountId, isPrivate: true, ownerUserId: seed.owner.id }]);
      expect(before.bill).toMatchObject([{ id: seed.billId, status: "active", maturityNetProceeds: null }]);
      expect(before.audit).toEqual([]);
    }
    expect(await readMembership(home.householdId)).toEqual(expect.arrayContaining([
      { userId: home.owner.id, role: "owner" }, { userId: peer.id, role: "member" },
    ]));

    expect(await processTBillMaturities()).toEqual({ matured: 2, skipped: 0, notDue: 0, failed: 0, errors: [] });
    const [markedHome, markedOther] = await Promise.all([readFixture(home), readFixture(other)]);
    expectMaturity(markedHome, home, "99.70", "0.30");
    expectMaturity(markedOther, other, "198.50", "1.50");
    expect(markedHome.account).toEqual(beforeHome.account);
    expect(markedOther.account).toEqual(beforeOther.account);

    expect(await processTBillMaturities()).toEqual({ matured: 0, skipped: 2, notDue: 0, failed: 0, errors: [] });
    discovery.mockRestore();
    clock.mockRestore();
    expect(await readFixture(home)).toEqual(markedHome);
    expect(await readFixture(other)).toEqual(markedOther);

    expect(await eraseAccount({ userId: peer.id, userEmail: peer.email, householdId: home.householdId }))
      .toEqual({ householdDeleted: false });
    expect(await readMembership(home.householdId)).toEqual([{ userId: home.owner.id, role: "owner" }]);
    expect(await readFixture(home)).toEqual(markedHome);
    expect(await readFixture(other)).toEqual(markedOther);

    expect(await eraseAccount({ userId: home.owner.id, userEmail: home.owner.email, householdId: home.householdId }))
      .toEqual({ householdDeleted: true });
    expect(await db.select().from(households).where(eq(households.id, home.householdId))).toEqual([]);
    expect(await readFixture(home)).toEqual({ account: [], bill: [], audit: [] });
    expect(await readFixture(other)).toEqual(markedOther);
  } finally {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    // The system audit has neither FK. Clean by the generated IDs even if setup or erasure failed midway.
    await db.transaction(async tx => {
      await tx.delete(auditLogs).where(or(inArray(auditLogs.entityId, [...billIds, ...userIds]),
        inArray(auditLogs.householdId, householdIds), inArray(auditLogs.userId, userIds)));
      await tx.delete(grzTBills).where(inArray(grzTBills.id, billIds));
      await tx.delete(households).where(inArray(households.id, householdIds));
      await tx.delete(users).where(inArray(users.id, userIds));
    });
  }
}, 40_000);
