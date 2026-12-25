import { randomUUID } from "node:crypto";
import { and, eq, or } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  accounts, auditLogs, fxRates, holdings, householdSecurityPriceOverrides, investmentOpeningOperationReceipts,
  investmentTransactions, securities, taxLotDisposals, taxLots, transactions,
} from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../__tests__/signed-household-fixture";
import { createFXRateRepository, createFXRateService, setGlobalFXService } from "../../core/calculations";
import { db } from "../../db";

const holdingsPath = "/holdings";
const summaryPaths = ["/portfolio", "/portfolio/summary"] as const;
const acquiredDate = "2020-01-02";
const zmw = (amount: string) => ({ amount, currency: "ZMW" });

function signedGet(owner: SignedHousehold, path: string) {
  return request(owner.app).get("/api/investments" + path).set(owner.headers).query({ currency: "ZMW" });
}

async function readViews(owner: SignedHousehold) {
  const holdingsResponse = await signedGet(owner, holdingsPath).expect(200);
  expect(holdingsResponse.body).toMatchObject({ success: true, meta: { baseCurrency: "ZMW" } });
  const summaries = [];
  for (const path of summaryPaths) {
    const response = await signedGet(owner, path).expect(200);
    expect(response.body).toMatchObject({ success: true, meta: { baseCurrency: "ZMW" } });
    summaries.push({ path, data: response.body.data });
  }
  return { holdings: holdingsResponse.body.data, summaries };
}

async function financialRows({ householdId, userId }: SignedHousehold) {
  return {
    accounts: await db.select().from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    securities: await db.select().from(securities).where(eq(securities.ownerHouseholdId, householdId)).orderBy(securities.id),
    priceOverrides: await db.select().from(householdSecurityPriceOverrides)
      .where(eq(householdSecurityPriceOverrides.householdId, householdId)).orderBy(householdSecurityPriceOverrides.id),
    holdings: await db.select().from(holdings).where(eq(holdings.householdId, householdId)).orderBy(holdings.id),
    cash: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    purchases: await db.select().from(investmentTransactions)
      .where(eq(investmentTransactions.householdId, householdId)).orderBy(investmentTransactions.id),
    lots: await db.select().from(taxLots).where(eq(taxLots.householdId, householdId)).orderBy(taxLots.id),
    disposals: await db.select().from(taxLotDisposals).where(eq(taxLotDisposals.householdId, householdId)).orderBy(taxLotDisposals.id),
    openingReceipts: await db.select().from(investmentOpeningOperationReceipts)
      .where(eq(investmentOpeningOperationReceipts.householdId, householdId)).orderBy(investmentOpeningOperationReceipts.operationId),
    audit: await db.select().from(auditLogs)
      .where(or(eq(auditLogs.householdId, householdId), eq(auditLogs.userId, userId))).orderBy(auditLogs.id),
  };
}

describe("C3-23 / NEW-35 signed native-ZMW valuation keeps unknown basis distinct from zero", () => {
  let owner: SignedHousehold | undefined;

  beforeAll(async () => {
    owner = await createSignedHousehold("c323-basis", "ZMW");
    // getTestApp mounts the routes but does not run application startup. Use the
    // real FX service as in R12. Native ZMW needs neither a quote nor a provider.
    setGlobalFXService(createFXRateService(createFXRateRepository(db, fxRates)));
  }, 30_000);

  afterAll(async () => {
    // Opening receipts allow removal through whole-household cleanup. The
    // securities, custody and sessions are all owned by this fresh fixture.
    await owner?.cleanup(undefined, true);
  });

  it("keeps the priced legacy position in holdings and both portfolio totals without inventing a return", async () => {
    if (!owner) throw new Error("Missing signed native-basis fixture");
    const signedOwner = owner;
    const { householdId, userId } = signedOwner;
    const accountId = await insertAccount(signedOwner, { type: "investment", isPrivate: true, isHidden: false });
    const known = [
      { securityId: randomUUID(), operationId: randomUUID(), type: "stock", quantity: "2", storedQuantity: "2.00000000",
        price: "50.0000", basis: "80.00", value: "100.00", gain: "20.00", percent: 25 },
      { securityId: randomUUID(), operationId: randomUUID(), type: "etf", quantity: "3", storedQuantity: "3.00000000",
        price: "20.0000", basis: "0.00", value: "60.00", gain: "60.00", percent: 0 },
    ] as const;

    await db.insert(securities).values(known.map(position => ({
      id: position.securityId, ownerHouseholdId: householdId, type: position.type, currency: "ZMW", currentPrice: position.price,
      name: "Synthetic declared opening " + position.type, symbol: "C323" + position.securityId.slice(0, 10),
    })));

    const controls = [];
    for (const position of known) {
      const response = await request(signedOwner.app).post("/api/investments/holdings").set(signedOwner.headers).send({
        operationId: position.operationId, expectedCurrency: "ZMW", accountId, securityId: position.securityId,
        quantity: position.quantity, costBasis: position.basis, acquiredDate,
      }).expect(201);
      const opening = response.body.data;
      expect(opening).toMatchObject({
        id: expect.any(String), accountId, securityId: position.securityId, quantity: position.storedQuantity,
        costBasis: position.basis, costBasisZmw: position.basis, acquisitionFxRate: null,
      });
      const id: string = opening.id;
      controls.push({ ...position, id });
    }

    const knownRows = await financialRows(signedOwner);
    expect(knownRows.accounts).toMatchObject([{
      id: accountId, householdId, ownerUserId: userId, currency: "ZMW", isPrivate: true,
      isHidden: false, deletedAt: null, balance: "100.00",
    }]);
    expect(knownRows.priceOverrides).toEqual([]);
    expect(knownRows.cash).toEqual([]);
    expect(knownRows.disposals).toEqual([]);
    expect(knownRows.openingReceipts).toHaveLength(2);
    expect(knownRows.purchases).toHaveLength(2);
    expect(knownRows.lots).toHaveLength(2);
    for (const position of controls) {
      expect(knownRows.openingReceipts.find(row => row.operationId === position.operationId)).toMatchObject({
        actorUserId: userId, householdId, holdingId: position.id, currency: "ZMW",
      });
      const purchase = knownRows.purchases.find(row => row.holdingId === position.id);
      expect(purchase).toMatchObject({
        type: "buy", amount: position.basis, amountZmw: position.basis, currency: "ZMW",
        price: null, fxRate: null, linkedTransactionId: null,
      });
      expect(knownRows.lots.find(row => row.holdingId === position.id)).toMatchObject({
        transactionId: purchase?.id, costBasis: position.basis, costBasisZmw: position.basis,
      });
    }
    const knownHoldings = controls.map(row => expect.objectContaining({
      id: row.id, accountId, quantity: row.storedQuantity, costBasis: row.basis,
      currentValue: zmw(row.value), costBasisBase: zmw(row.basis), gainLoss: zmw(row.gain),
      gainLossPercent: row.percent, fxRateUsed: 1,
      security: expect.objectContaining({ id: row.securityId, type: row.type, currency: "ZMW", currentPrice: row.price }),
    }));
    const knownByType = { stock: zmw("100.00"), etf: zmw("60.00") };
    const full = await readViews(signedOwner);
    expect(full.holdings).toHaveLength(2);
    expect(full.holdings).toEqual(expect.arrayContaining(knownHoldings));
    for (const { path, data } of full.summaries) {
      expect(data, path).toMatchObject({
        totalValue: zmw("160.00"), totalCostBasis: zmw("80.00"), totalGainLoss: zmw("80.00"),
        totalGainLossPercent: 100, holdingsCount: 2, totalIncludingAlternatives: zmw("160.00"),
      });
      expect(data.byType, path).toEqual(knownByType);
    }
    expect(await financialRows(signedOwner)).toEqual(knownRows);

    const legacyId = randomUUID();
    const legacySecurityId = randomUUID();
    await db.transaction(async tx => {
      await tx.insert(securities).values({
        id: legacySecurityId, ownerHouseholdId: householdId, type: "bond", currency: "ZMW", currentPrice: null,
        name: "Synthetic pre-receipt security", symbol: "C323" + legacySecurityId.slice(0, 10),
      });
      // Synthetic pre-receipt holding: preserve the absent basis and do not
      // invent an opening, acquisition date, historical purchase or tax lot.
      await tx.insert(holdings).values({
        id: legacyId, householdId, accountId, securityId: legacySecurityId, quantity: "2.5",
        costBasis: null, costBasisZmw: null, acquisitionFxRate: null, acquiredDate: null,
      });
    });

    // A missing market price has a different contract from a priced holding
    // with unknown cost. Exercise the same custody without its mark first.
    const unpricedRows = await financialRows(signedOwner);
    expect(unpricedRows.securities.find(row => row.id === legacySecurityId)).toMatchObject({
      ownerHouseholdId: householdId, currentPrice: null,
    });
    for (const path of [holdingsPath, ...summaryPaths]) {
      const missing = await signedGet(signedOwner, path).expect(422);
      expect(missing.body, path).toMatchObject({ success: false, error: { code: "FINANCIAL_DATA_UNAVAILABLE" } });
      expect(missing.body, path).not.toHaveProperty("data");
    }
    expect(await financialRows(signedOwner)).toEqual(unpricedRows);
    await db.update(securities).set({ currentPrice: "40.0000" })
      .where(and(eq(securities.id, legacySecurityId), eq(securities.ownerHouseholdId, householdId)));

    const mixedRows = await financialRows(signedOwner);
    expect(mixedRows.holdings).toHaveLength(3);
    expect(mixedRows.holdings.find(row => row.id === legacyId)).toMatchObject({
      householdId, accountId, securityId: legacySecurityId, quantity: "2.50000000",
      costBasis: null, costBasisZmw: null, acquisitionFxRate: null, acquiredDate: null,
    });
    expect({
      ...mixedRows,
      holdings: mixedRows.holdings.filter(row => row.id !== legacyId),
      securities: mixedRows.securities.filter(row => row.id !== legacySecurityId),
    }).toEqual(knownRows);

    const mixed = await readViews(signedOwner);
    expect(await financialRows(signedOwner)).toEqual(mixedRows);
    expect(mixed.holdings).toHaveLength(3);
    expect(mixed.holdings).toEqual(expect.arrayContaining(knownHoldings));
    const legacy = (mixed.holdings as Array<{ id: string }>).find(row => row.id === legacyId);
    expect(legacy).toMatchObject({
      id: legacyId, accountId, quantity: "2.50000000", currentValue: zmw("100.00"), fxRateUsed: 1, costBasis: null,
      security: { id: legacySecurityId, type: "bond", currency: "ZMW", currentPrice: "40.0000" },
    });
    expect.soft(legacy, holdingsPath).toMatchObject({ costBasisBase: null, gainLoss: null, gainLossPercent: null });
    for (const { path, data } of mixed.summaries) {
      expect(data, path).toMatchObject({
        totalValue: zmw("260.00"), holdingsCount: 3, totalIncludingAlternatives: zmw("260.00"),
      });
      expect(data.byType, path).toEqual({ ...knownByType, bond: zmw("100.00") });
      expect.soft(data, path).toMatchObject({ totalCostBasis: null, totalGainLoss: null, totalGainLossPercent: null });
    }
  });
});
