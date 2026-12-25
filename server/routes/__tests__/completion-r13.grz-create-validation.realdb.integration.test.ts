/**
 * NEW-23 (R13.3): GRZ bond and T-bill acquisition records refuse impossible
 * values over real HTTP and write nothing: face value and price must be
 * positive two-decimal amounts, maturity must follow purchase, a bill cannot be
 * priced above face and its tenor must be positive. A bill bought at face
 * (zero interest) stays valid.
 */
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { and, eq, inArray, like } from "drizzle-orm";
import { accounts, auditLogs, grzBondPayments, grzBonds, grzTBills, investmentTransactions, transactions } from "@shared/schema";
import { db } from "../../db";
import { businessAuditService } from "../../services/BusinessAuditService";
import type { TransactionType } from "../../utils/withTransaction";
import { processTBillMaturities } from "../../services/investment/processTBillMaturities";
import { a, b, actors, app, ids, reset, start, stop } from "../../modules/tags/__tests__/completion-r04.tags.fixture";

const post = (path: string) => request(app).post(path).set("Cookie", actors.get("owner")!.cookie)
  .set("X-Capital-Subject", actors.get("owner")!.id).set("X-Capital-Household", a);
const bond = (overrides: Record<string, unknown> = {}) => ({ accountId: ids.sharedAccount, isin: "ZM0000000001", bondName: "R13_CREATE_BOND",
  tenorYears: 2, faceValue: "1000.00", purchasePrice: "950.00", couponRate: "0.0800", couponFrequency: 2,
  purchaseDate: "2025-06-30", firstCouponDate: "2025-12-31", maturityDate: "2027-12-31", ...overrides });
const bill = (overrides: Record<string, unknown> = {}) => ({ accountId: ids.sharedAccount, isin: "ZM0000000002", tbillName: "R13_CREATE_BILL",
  tenorDays: 91, faceValue: "1000.00", purchasePrice: "970.00", purchaseDate: "2026-07-01", maturityDate: "2026-09-30", ...overrides });

const acquisition = {
  bond: { path: "/api/grz/bonds", entityType: "grz_bond", input: bond },
  bill: { path: "/api/grz/tbills", entityType: "grz_tbill", input: bill },
} as const;
type Instrument = keyof typeof acquisition;

const observedIds = { grz_bond: new Set<string>(), grz_tbill: new Set<string>() };
const money = (amount: string) => ({ amount, currency: "ZMW" });

function readHolding(instrument: Instrument, id: string, reader: typeof db | TransactionType = db) {
  return instrument === "bond"
    ? reader.select().from(grzBonds).where(eq(grzBonds.id, id))
    : reader.select().from(grzTBills).where(eq(grzTBills.id, id));
}

function readBondSchedule(id: string, reader: typeof db | TransactionType = db) {
  return reader.select().from(grzBondPayments).where(eq(grzBondPayments.bondId, id))
    .orderBy(grzBondPayments.paymentDate, grzBondPayments.paymentType);
}

function readAcquisitionAudit(instrument: Instrument, id: string, reader: typeof db | TransactionType = db) {
  return reader.select().from(auditLogs).where(and(
    eq(auditLogs.entityType, acquisition[instrument].entityType), eq(auditLogs.entityId, id),
  ));
}

async function readCash() {
  return {
    accounts: await db.select().from(accounts).where(inArray(accounts.householdId, [a, b])).orderBy(accounts.id),
    postings: await db.select().from(transactions).where(inArray(transactions.householdId, [a, b])).orderBy(transactions.id),
    movements: await db.select().from(investmentTransactions).where(inArray(investmentTransactions.householdId, [a, b]))
      .orderBy(investmentTransactions.id),
  };
}

const couponDates = ["2025-12-31", "2026-06-30", "2026-12-31", "2027-06-30", "2027-12-31"];
function scheduledBondPayments(id: string) {
  const scheduled = { bondId: id, status: "scheduled", actualPaymentDate: null, incomeTransactionId: null, investmentTransactionId: null };
  return [
    ...couponDates.map(paymentDate => ({ ...scheduled, paymentDate, paymentType: "coupon",
      grossAmount: "40.00", withholdingTax: "6.00", netAmount: "34.00" })),
    { ...scheduled, paymentDate: "2027-12-31", paymentType: "principal",
      grossAmount: "1000.00", withholdingTax: "0.00", netAmount: "1000.00" },
  ];
}

function expectedHolding(instrument: Instrument, id: string, accountId: string | null) {
  const common = { id, householdId: a, accountId, faceValue: "1000.00", status: "active" };
  return instrument === "bond"
    ? { ...common, isin: "ZM0000000001", bondName: "R13_CREATE_BOND", tenorYears: 2,
      purchasePrice: "950.00", purchaseDate: "2025-06-30", couponRate: "0.0800", couponFrequency: 2,
      firstCouponDate: "2025-12-31", maturityDate: "2027-12-31" }
    : { ...common, isin: "ZM0000000002", tbillName: "R13_CREATE_BILL", tenorDays: 91,
      purchasePrice: "970.00", purchaseDate: "2026-07-01", maturityDate: "2026-09-30",
      purchaseYield: "0.1241", discountAmount: "30.00" };
}

const getHoldingList = (instrument: Instrument, role: "owner" | "member") => {
  const actor = actors.get(role)!;
  return request(app).get(acquisition[instrument].path).set("Cookie", actor.cookie)
    .set("X-Capital-Subject", actor.id).set("X-Capital-Household", a);
};

async function clean() {
  const owned = await db.select({ id: grzBonds.id }).from(grzBonds).where(inArray(grzBonds.householdId, [a, b]));
  const bills = await db.select({ id: grzTBills.id }).from(grzTBills).where(inArray(grzTBills.householdId, [a, b]));
  for (const row of owned) observedIds.grz_bond.add(row.id);
  for (const row of bills) observedIds.grz_tbill.add(row.id);
  for (const entityType of ["grz_bond", "grz_tbill"] as const) {
    const entityIds = [...observedIds[entityType]];
    if (entityIds.length) await db.delete(auditLogs).where(and(eq(auditLogs.entityType, entityType),
      inArray(auditLogs.entityId, entityIds)));
    observedIds[entityType].clear();
  }
  if (owned.length) await db.delete(grzBondPayments).where(inArray(grzBondPayments.bondId, owned.map(row => row.id)));
  await db.delete(grzBonds).where(inArray(grzBonds.householdId, [a, b]));
  await db.delete(grzTBills).where(inArray(grzTBills.householdId, [a, b]));
  // A-42's maturity case books a payout and its interest income.
  await db.delete(investmentTransactions).where(inArray(investmentTransactions.householdId, [a, b]));
  await db.delete(transactions).where(and(inArray(transactions.householdId, [a, b]), like(transactions.name, "T-Bill Interest:%")));
}
const written = async () => ({ bonds: await db.select().from(grzBonds).where(inArray(grzBonds.householdId, [a, b])),
  bills: await db.select().from(grzTBills).where(inArray(grzTBills.householdId, [a, b])),
  // Only this file's actors: another file's system maturity run may audit its own bills.
  // A private holding's audit has no household but still names the acting user.
  audit: await db.select().from(auditLogs).where(and(inArray(auditLogs.entityType, ["grz_bond", "grz_tbill"]),
    inArray(auditLogs.userId, [...actors.values()].map(actor => actor.id)))) });

describe("R13.3 GRZ acquisition records refuse impossible values", () => {
  beforeAll(async () => { await start(); }, 30_000);
  beforeEach(async () => { await clean(); await reset(); });
  afterEach(clean);
  afterAll(async () => { await clean(); await stop(); });

  it.each([
    ["zero face value", { faceValue: "0.00" }],
    ["negative face value", { faceValue: "-1000.00" }],
    ["malformed face value", { faceValue: "1e3" }],
    ["zero purchase price", { purchasePrice: "0.00" }],
    ["negative purchase price", { purchasePrice: "-950.00" }],
    ["three-decimal price", { purchasePrice: "950.001" }],
    ["maturity before purchase", { purchaseDate: "2028-01-01" }],
    ["zero tenor", { tenorYears: 0 }],
  ])("refuses a bond with %s", async (_label, overrides) => {
    await post("/api/grz/bonds").send(bond(overrides)).expect(400);
    expect(await written()).toEqual({ bonds: [], bills: [], audit: [] });
  });

  it.each([
    ["zero face value", { faceValue: "0.00", purchasePrice: "0.00" }],
    ["negative face value", { faceValue: "-1000.00" }],
    ["malformed price", { purchasePrice: "abc" }],
    ["zero price", { purchasePrice: "0.00" }],
    ["price above face", { purchasePrice: "1000.01" }],
    ["maturity before purchase", { maturityDate: "2026-06-30" }],
    ["maturity on purchase", { maturityDate: "2026-07-01" }],
    ["zero tenor", { tenorDays: 0 }],
    ["negative tenor", { tenorDays: -91 }],
    // NEW-35: the annualised yield would not fit its column.
    ["a price too low for its yield to be recorded", { purchasePrice: "0.01" }],
    // A-42: the maturity job cannot settle a bill that names no account.
    ["no settlement account", { accountId: undefined }],
    ["a null settlement account", { accountId: null }],
  ])("refuses a T-bill with %s", async (_label, overrides) => {
    await post("/api/grz/tbills").send(bill(overrides)).expect(400);
    expect(await written()).toEqual({ bonds: [], bills: [], audit: [] });
  });

  it.each([
    ["a non-ZMW account", { currency: "USD" }],
    ["a ZMW liability account", { type: "credit", isAsset: false }],
    ["an archived ZMW asset account", { isArchived: true }],
  ] as const)("A-42: refuses a T-bill settling into %s", async (_label, overrides) => {
    const [settlement] = await db.insert(accounts).values({
      householdId: a,
      ownerUserId: actors.get("owner")!.id,
      name: "Synthetic settlement account",
      type: "checking",
      currency: "ZMW",
      isAsset: true,
      isArchived: false,
      isPrivate: false,
      initialBalance: "0.00",
      balance: "0.00",
      ...overrides,
    }).returning({ id: accounts.id });

    const response = await post("/api/grz/tbills").send(bill({ accountId: settlement.id })).expect(400);
    expect(response.body.error).toMatchObject({ code: "VALIDATION_ERROR" });
    expect(await written()).toEqual({ bonds: [], bills: [], audit: [] });
  });

  it("A-42: a T-bill recorded with its settlement account matures into that account", async () => {
    // Due 2026-09-30, already past: the next maturity run makes it due, and the
    // confirmed receipt (A-36) pays into the recorded account.
    const created = await post("/api/grz/tbills").send(bill()).expect(201);
    const run = await processTBillMaturities();
    expect(run.errors).not.toContainEqual(expect.objectContaining({ billId: created.body.data.id }));
    await post(`/api/grz/tbills/${created.body.data.id}/confirm-receipt`).send({ operationId: randomUUID(),
      accountId: ids.sharedAccount, date: "2026-10-01", receiptConfirmed: true, receivedAmount: { amount: "995.50", currency: "ZMW" } }).expect(200);
    const [matured] = await db.select().from(grzTBills).where(eq(grzTBills.id, created.body.data.id));
    expect(matured).toMatchObject({ status: "matured", accountId: ids.sharedAccount });
    const [income] = await db.select().from(transactions).where(eq(transactions.id, matured.maturityIncomeTxId!));
    expect(income).toMatchObject({ accountId: ids.sharedAccount, amount: "25.50", type: "income" });
  });

  it("NEW-35: a T-bill bought part-way through its tenor earns its yield over the days held", async () => {
    // 200 days: 30 / 970 x 365 / 200. Over the 364-day tenor it would read 0.0310.
    const created = await post("/api/grz/tbills").send(bill({ tenorDays: 364, maturityDate: "2027-01-17" })).expect(201);
    expect(created.body.data).toMatchObject({ tenorDays: 364, purchaseYield: "0.0564" });
    const [audit] = await readAcquisitionAudit("bill", created.body.data.id);
    expect(audit.details).toMatchObject({ newValue: { purchaseYield: "0.0564" } });
  });

  it("accepts a valid bond and a zero-interest T-bill bought at face", async () => {
    await post("/api/grz/bonds").send(bond()).expect(201);
    const atFace = await post("/api/grz/tbills").send(bill({ purchasePrice: "1000.00" })).expect(201);
    expect(atFace.body.data).toMatchObject({ faceValue: { amount: "1000.00", currency: "ZMW" }, purchasePrice: { amount: "1000.00", currency: "ZMW" }, discountAmount: { amount: "0.00", currency: "ZMW" } });
    const after = await written();
    expect([after.bonds.length, after.bills.length]).toEqual([1, 1]);
  });

  it.each([
    { instrument: "bond", custody: "private" },
    { instrument: "bill", custody: "private" },
    { instrument: "bond", custody: "shared" },
    { instrument: "bill", custody: "shared" },
    { instrument: "bond", custody: "account-less" },
  ] as const)("NEW-32 audits a registered $instrument for its $custody custody audience", async ({ instrument, custody }) => {
    const owner = actors.get("owner")!.id;
    const accountId = custody === "private" ? ids.privateAccount : custody === "shared" ? ids.sharedAccount : null;
    const before = await readCash();
    const endpoint = acquisition[instrument];

    const created = await post(endpoint.path).send(endpoint.input({ accountId })).expect(201);
    const { id } = created.body.data as { id: string };
    expect(id).toMatch(/^[0-9a-f-]{36}$/);
    observedIds[endpoint.entityType].add(id);
    const holding = expectedHolding(instrument, id, accountId);
    expect(await readHolding(instrument, id)).toMatchObject([holding]);
    const wire = { id, accountId, status: "active", faceValue: money(holding.faceValue), purchasePrice: money(holding.purchasePrice) };
    expect(created.body.data).toMatchObject(wire);
    if (instrument === "bond") {
      expect(await readBondSchedule(id)).toMatchObject(scheduledBondPayments(id));
    }

    const ownerList = await getHoldingList(instrument, "owner").expect(200);
    const memberList = await getHoldingList(instrument, "member").expect(200);
    expect(ownerList.body.data.filter((row: { id: string }) => row.id === id)).toEqual([expect.objectContaining(wire)]);
    if (custody === "private") {
      expect(memberList.body.data.map((row: { id: string }) => row.id)).not.toContain(id);
    } else {
      expect(memberList.body.data.filter((row: { id: string }) => row.id === id)).toEqual([expect.objectContaining(wire)]);
    }

    expect(await readCash()).toEqual(before);
    expect(await readAcquisitionAudit(instrument, id)).toEqual([expect.objectContaining({
      entityType: endpoint.entityType, entityId: id, action: "CREATE", userId: owner,
      householdId: custody === "private" ? null : a,
    })]);
  });

  it.each(["bond", "bill"] as const)("NEW-32 rolls back private %s acquisition after the real audit insert", async instrument => {
    const owner = actors.get("owner")!.id;
    const endpoint = acquisition[instrument];
    const before = { ...await written(), cash: await readCash() };
    const realLog = businessAuditService.log.bind(businessAuditService);
    const staged = vi.fn<(observation: {
      id: string;
      holding: Awaited<ReturnType<typeof readHolding>>;
      schedule: Awaited<ReturnType<typeof readBondSchedule>>;
      audit: Awaited<ReturnType<typeof readAcquisitionAudit>>;
    }) => void>();
    const fault = vi.spyOn(businessAuditService, "log").mockImplementation(async entry => {
      if (entry.entityType !== endpoint.entityType || entry.action !== "CREATE" || !entry.entityId) return realLog(entry);
      const id = entry.entityId;
      const [target] = await readHolding(instrument, id, entry.tx ?? db);
      if (target?.householdId !== a || target.accountId !== ids.privateAccount) return realLog(entry);
      observedIds[endpoint.entityType].add(id);
      await realLog(entry);
      if (!entry.tx) throw new Error("The acquisition audit must have a transaction");

      staged({
        id, holding: await readHolding(instrument, id, entry.tx),
        schedule: instrument === "bond" ? await readBondSchedule(id, entry.tx) : [],
        audit: await readAcquisitionAudit(instrument, id, entry.tx),
      });
      throw new Error("Synthetic GRZ acquisition failure after staging its CREATE audit");
    });

    try {
      const failed = await post(endpoint.path).send(endpoint.input({ accountId: ids.privateAccount })).expect(500);
      expect(failed.body).not.toHaveProperty("data");
      expect(staged).toHaveBeenCalledOnce();
      const observed = staged.mock.calls[0][0];
      const { id } = observed;
      expect(observed.holding).toMatchObject([expectedHolding(instrument, id, ids.privateAccount)]);
      expect(observed.schedule).toMatchObject(instrument === "bond" ? scheduledBondPayments(id) : []);
      expect(observed.audit).toEqual([expect.objectContaining({
        entityType: endpoint.entityType, entityId: id, action: "CREATE", userId: owner,
      })]);

      expect(await readHolding(instrument, id)).toEqual([]);
      if (instrument === "bond") expect(await readBondSchedule(id)).toEqual([]);
      expect(await readAcquisitionAudit(instrument, id)).toEqual([]);
      expect({ ...await written(), cash: await readCash() }).toEqual(before);
    } finally {
      fault.mockRestore();
    }
  });

  it("NEW-35: answers every GRZ amount as ZMW MoneyDto and labels its conventions as policy defaults pending OI-03", async () => {
    const zmw = (amount: string) => ({ amount, currency: "ZMW" });
    const createdBond = await post("/api/grz/bonds").send(bond()).expect(201);
    expect(createdBond.body.data).toMatchObject({ faceValue: zmw("1000.00"), purchasePrice: zmw("950.00"),
      couponRate: "0.0800", soldPrice: null, saleFees: null, saleCostBasis: null, saleRealizedGain: null });
    const createdBill = await post("/api/grz/tbills").send(bill()).expect(201);
    expect(createdBill.body.data).toMatchObject({ faceValue: zmw("1000.00"), purchasePrice: zmw("970.00"), discountAmount: zmw("30.00") });

    const get = (path: string) => request(app).get(path).set("Cookie", actors.get("owner")!.cookie)
      .set("X-Capital-Subject", actors.get("owner")!.id).set("X-Capital-Household", a);
    const bonds = (await get("/api/grz/bonds").expect(200)).body;
    const listed = bonds.data.find((row: { id: string }) => row.id === createdBond.body.data.id);
    expect(listed).toMatchObject({ faceValue: zmw("1000.00"), purchasePrice: zmw("950.00") });
    // Semi-annual 8% from 2025-12-31 to 2027-12-31: five 40.00 coupons withheld at the 15% policy default, then the principal.
    expect(listed.payments.map((row: { paymentType: string; grossAmount: unknown; withholdingTax: unknown; netAmount: unknown }) =>
      [row.paymentType, row.grossAmount, row.withholdingTax, row.netAmount])).toEqual([
      ...Array.from({ length: 5 }, () => ["coupon", zmw("40.00"), zmw("6.00"), zmw("34.00")]),
      ["principal", zmw("1000.00"), zmw("0.00"), zmw("1000.00")],
    ]);
    const bills = (await get("/api/grz/tbills").expect(200)).body;
    expect(bills.data.find((row: { id: string }) => row.id === createdBill.body.data.id))
      .toMatchObject({ faceValue: zmw("1000.00"), purchasePrice: zmw("970.00"), discountAmount: zmw("30.00") });

    for (const body of [bonds, bills]) {
      expect(body.meta.policy).toMatchObject({ status: "policy_default_pending_OI-03", label: "Policy default, pending OI-03",
        couponWithholding: { value: "0.15" }, tbillDiscountWithholding: { value: "0.15" }, principalWithholding: { value: "0" },
        bondSaleWithholding: { value: "0" }, tbillYieldDayBasis: { value: "ACT/365" }, auctionYieldDayBasis: { value: "ACT/360" },
        accruedInterestDayCount: { value: "ACT/365" } });
    }
  });
});
