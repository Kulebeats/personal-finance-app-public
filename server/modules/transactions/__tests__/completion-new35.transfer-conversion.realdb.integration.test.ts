import { randomUUID } from "node:crypto";
import Decimal from "decimal.js";
import { and, eq, inArray, or } from "drizzle-orm";
import request from "supertest";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { shiftCalendarDate } from "@shared/household-calendar";
import {
  accounts, auditLogs, fxRates, householdFxRateOverrides, householdMembers, outboxEvents, transactions, users,
  ruleExecutionLog,
} from "@shared/schema";
import {
  createSignedHousehold, insertAccount, stepUpSignedHousehold, type SignedHousehold,
} from "../../../__tests__/signed-household-fixture";
import { hashPassword } from "../../../auth";
import { createFXRateRepository, createFXRateService, setGlobalFXService } from "../../../core/calculations";
import { db, pool } from "../../../db";
import { householdToday } from "../../../services/householdCalendarToday";

type Actor = Pick<SignedHousehold, "app" | "headers">;
type Side = "outflow" | "inflow";
type Privacy = "shared" | "private source" | "private destination";
type Leg = { id: string; updatedAt: string; convertedAmount?: unknown; transferAccountId?: unknown; fxRate?: unknown };
type Pair = Record<Side, Leg>;
type Terms = Awaited<ReturnType<typeof transferTerms>>;

const transactionPath = "/api/transactions";
const transferPath = `${transactionPath}/transfer`;
const originalName = "Synthetic EUR to USD transfer";
const renamed = "Synthetic renamed EUR to USD transfer";
const originalNotes = "Original transfer notes";
const native = {
  outflow: { amount: "10.00", currency: "EUR" },
  inflow: { amount: "12.00", currency: "USD" },
};
const baseAmount = { amount: "300.00", currency: "ZMW" };
const transferVersion = z.string().datetime({ offset: true });

let fixture: SignedHousehold | undefined;
let day: string;
let peerId: string | undefined;
const owner = () => fixture!;

async function signedPeer(): Promise<Actor> {
  const id = randomUUID();
  const email = `transfer-peer-${id}@example.invalid`;
  const password = "SyntheticTransferPeer123!";
  const { app, householdId } = owner();
  await db.insert(users).values({
    id, email, username: `transfer-peer-${id}`, passwordHash: await hashPassword(password), emailVerified: true,
  });
  peerId = id;
  await db.insert(householdMembers).values({ householdId, userId: id, role: "member" });
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  return { app, headers: {
    Cookie: (login.headers["set-cookie"] as unknown as string[]).join("; "),
    "X-Capital-Subject": id,
    "X-Capital-Household": householdId,
  } };
}

async function transferTerms(privacy: Privacy) {
  const fromAccountId = await insertAccount(owner(), {
    currency: "EUR", initialBalance: "100.00", balance: "100.00", isPrivate: privacy === "private source",
  });
  const toAccountId = await insertAccount(owner(), {
    currency: "USD", initialBalance: "0.00", balance: "0.00", isPrivate: privacy === "private destination",
  });
  return {
    fromAccountId, toAccountId, date: day, name: originalName, notes: originalNotes,
    amount: native.outflow, fxRate: "1.20", fxSource: "manual", idempotencyKey: randomUUID(),
  };
}

function post(terms: Terms) {
  const { app, headers } = owner();
  return request(app).post(transferPath).set(headers).send(terms);
}

function rename(pair: Pair, terms: Terms) {
  const { app, headers } = owner();
  const { idempotencyKey: _, ...termsForEdit } = terms;
  const expectedUpdatedAt = pair.outflow.updatedAt;
  expect(expectedUpdatedAt).toEqual(expect.any(String));
  return request(app).put(`${transferPath}/${pair.outflow.id}`).set(headers)
    .send({ ...termsForEdit, expectedUpdatedAt, name: renamed });
}

function detail(actor: Actor, id: string) {
  return request(actor.app).get(`${transactionPath}/${id}`).set(actor.headers);
}

async function snapshot() {
  const { householdId } = owner();
  return {
    legs: await db.select().from(transactions).where(eq(transactions.householdId, householdId)).orderBy(transactions.id),
    balances: await db.select({ id: accounts.id, currency: accounts.currency, balance: accounts.balance })
      .from(accounts).where(eq(accounts.householdId, householdId)).orderBy(accounts.id),
    events: await db.select({
      id: outboxEvents.id, kind: outboxEvents.eventType, aggregateId: outboxEvents.aggregateId, payload: outboxEvents.payload,
    }).from(outboxEvents).where(and(eq(outboxEvents.householdId, householdId),
      eq(outboxEvents.aggregateType, "transaction"))).orderBy(outboxEvents.id),
  };
}

function expectStored(state: Awaited<ReturnType<typeof snapshot>>, pair: Pair, terms: Terms, name: string) {
  expect.soft(state.legs.map(leg => leg.id)).toEqual([pair.outflow.id, pair.inflow.id].sort());
  const outflow = state.legs.find(leg => leg.id === pair.outflow.id);
  const inflow = state.legs.find(leg => leg.id === pair.inflow.id);
  expect.soft(outflow).toMatchObject({
    name, accountId: terms.fromAccountId, ...native.outflow, isTransferIn: false, postedBalanceDelta: "-10.00",
  });
  expect.soft(inflow).toMatchObject({
    name, accountId: terms.toAccountId, ...native.inflow, isTransferIn: true, postedBalanceDelta: "12.00",
  });
  expect.soft(outflow?.convertedAmount, `${name}: stored outflow household amount`).toBe("300.00");
  expect.soft(inflow?.convertedAmount, `${name}: stored inflow household amount`).toBe("300.00");
  expect.soft(state.balances).toHaveLength(2);
  expect.soft(state.balances).toEqual(expect.arrayContaining([
    { id: terms.fromAccountId, currency: "EUR", balance: "90.00" },
    { id: terms.toAccountId, currency: "USD", balance: "12.00" },
  ]));
}

function expectSafeConversion(leg: Leg | undefined, label: string, mayShowBase: boolean) {
  if (leg?.convertedAmount == null) return;
  expect.soft(leg.convertedAmount, label).toEqual(mayShowBase ? baseAmount : null);
}

function expectOwnerLeg(leg: Leg | undefined, pair: Pair, side: Side, label: string) {
  expect.soft(leg, label).toMatchObject({ id: pair[side].id, amount: native[side] });
  expectSafeConversion(leg, label, true);
}

function expectOwnerEditFields(leg: Leg | undefined, terms: Terms, side: Side, label: string) {
  const oppositeAccountId = side === "outflow" ? terms.toAccountId : terms.fromAccountId;
  expect.soft(leg?.transferAccountId, `${label}: opposite account for the edit form`).toBe(oppositeAccountId);
  const rate = leg?.fxRate;
  const matchesRate = typeof rate === "string" && /^\d{1,10}(?:\.\d{1,8})?$/.test(rate) &&
    new Decimal(rate).eq(terms.fxRate);
  expect.soft(matchesRate, `${label}: decimal string rate equivalent to 1.20`).toBe(true);
}

function wireValues(value: unknown, field: string): unknown[] {
  if (typeof value !== "object" || value === null) return [];
  return Object.entries(value).flatMap(([key, child]) => key === field ? [child] : wireValues(child, field));
}

function expectPrivateCounterpartSuppressed(response: request.Response, label: string, legId: string, accountId: string,
  currencyField: "fxBaseCurrency" | "fxQuoteCurrency") {
  const wire = response.text.toLowerCase();
  expect.soft(wire, `${label}: hidden leg ID`).not.toContain(legId.toLowerCase());
  expect.soft(wire, `${label}: hidden account ID`).not.toContain(accountId.toLowerCase());
  expect.soft(wireValues(response.body, "fxRate").filter(value => value != null), `${label}: private counterpart rate`)
    .toEqual([]);
  expect.soft(wireValues(response.body, currencyField).filter(value => value != null), `${label}: ${currencyField}`)
    .toEqual([]);
}

describe("NEW-35 signed cross-currency transfer conversion", () => {
  beforeAll(() => {
    setGlobalFXService(createFXRateService(createFXRateRepository(db, fxRates)));
  });

  beforeEach(async () => {
    fixture = undefined;
    peerId = undefined;
    fixture = await createSignedHousehold("new35-transfer", "ZMW");
    const { householdId, userId } = fixture;
    await stepUpSignedHousehold(fixture);
    day = await householdToday(db, householdId);
    await db.insert(householdFxRateOverrides).values({
      householdId, actorUserId: userId, fromCurrency: "EUR", toCurrency: "ZMW",
      effectiveDate: day, validThrough: shiftCalendarDate(day, 1), rate: "30",
    });
  });

  afterEach(async () => {
    // The household cascade keeps the real pair, posting intent and owned FX row together.
    await fixture?.cleanup(async () => {
      if (!peerId) return;
      await db.delete(auditLogs).where(eq(auditLogs.userId, peerId));
      await pool.query('DELETE FROM "session" WHERE sess->>\'userId\' = $1', [peerId]);
      await pool.query("DELETE FROM security_audit_logs WHERE user_id=$1 OR target_user_id=$1", [peerId]);
      await db.delete(householdMembers).where(eq(householdMembers.userId, peerId));
      await db.delete(users).where(eq(users.id, peerId));
    }, true);
  });

  it("keeps the booked conversion and both native balances through immediate replay and a versioned rename", async () => {
    const terms = await transferTerms("shared");
    const pair: Pair = (await post(terms).expect(201)).body.data;
    const created = await snapshot();
    const replay = await post(terms);
    const replayed = await snapshot();
    const edit = await rename(pair, terms);
    const edited = await snapshot();

    expectStored(created, pair, terms, originalName);
    expectStored(replayed, pair, terms, originalName);
    expect.soft(replay.status).toBe(200);
    expect.soft(replay.body).toMatchObject({ isDuplicate: true, data: {
      outflow: { id: pair.outflow.id }, inflow: { id: pair.inflow.id },
    } });
    expect.soft(replayed, "replay left the pair, balances and events unchanged").toEqual(created);

    expect.soft(edit.status).toBe(200);
    expectStored(edited, pair, terms, renamed);
    const events = edited.events.filter(event => event.kind === "transaction.updated");
    expect.soft(events.map(event => event.aggregateId).sort()).toEqual([pair.outflow.id, pair.inflow.id].sort());
    for (const event of events) {
      expect.soft(event.payload).toMatchObject({ id: event.aggregateId, changes: expect.arrayContaining(["name"]) });
      expect.soft(event.payload, `false conversion change on ${event.aggregateId}`).not.toMatchObject({
        changes: expect.arrayContaining(["convertedAmount"]),
      });
    }
  }, 30_000);

  it.each(["private source", "private destination"] as const)(
    "keeps the peer's visible native leg and suppresses its private counterpart around a rename (%s)", async privacy => {
      const terms = await transferTerms(privacy);
      const peer = await signedPeer();
      const pair: Pair = (await post(terms).expect(201)).body.data;
      const visible: Side = privacy === "private source" ? "inflow" : "outflow";
      const hidden: Side = visible === "outflow" ? "inflow" : "outflow";
      const id = pair[visible].id;
      const hiddenAccountId = hidden === "outflow" ? terms.fromAccountId : terms.toAccountId;
      const hiddenCurrencyField = hidden === "outflow" ? "fxBaseCurrency" : "fxQuoteCurrency";

      const beforeRename = await detail(peer, id);
      const edit = await rename(pair, terms);
      const { app, headers } = owner();
      const [ownerList, list, visibleDetail, hiddenDetail] = await Promise.all([
        request(app).get(transactionPath).set(headers),
        request(peer.app).get(transactionPath).set(peer.headers), detail(peer, id), detail(peer, pair[hidden].id),
      ]);
      const notes = "Peer metadata-only change";
      const metadataEdit = await request(peer.app).put(`${transactionPath}/${id}`).set(peer.headers).send({ notes });
      const stored = await snapshot();
      const rows: Leg[] = Array.isArray(list.body.data) ? list.body.data : [];
      expect.soft(edit.status, "owner rename").toBe(200);
      expect.soft(rows.map(row => row.id)).toEqual([id]);
      expect.soft(hiddenDetail.status).toBe(404);
      expect.soft(hiddenDetail.body.data).toBeUndefined();
      expect.soft(metadataEdit.body.data?.notes).toBe(notes);
      expect.soft(stored.legs.find(leg => leg.id === id)?.notes).toBe(notes);
      expect.soft(stored.legs.find(leg => leg.id === pair[hidden].id)?.notes).toBe(originalNotes);

      // Only a visible EUR source can justify exposing the EUR-derived household amount.
      const mayShowBase = visible === "outflow";
      for (const [label, response, leg, name] of [
        ["peer detail before rename", beforeRename, beforeRename.body.data as Leg | undefined, originalName],
        ["peer list after rename", list, rows.find(row => row.id === id), renamed],
        ["peer detail after rename", visibleDetail, visibleDetail.body.data as Leg | undefined, renamed],
        ["peer metadata PUT", metadataEdit, metadataEdit.body.data as Leg | undefined, renamed],
      ] as const) {
        expect.soft(response.status, label).toBe(200);
        expect.soft(leg, label).toMatchObject({ id, name, amount: native[visible] });
        expectSafeConversion(leg, label, mayShowBase);
        expectPrivateCounterpartSuppressed(response, label, pair[hidden].id, hiddenAccountId, hiddenCurrencyField);
      }

      const ownerRows: Leg[] = Array.isArray(ownerList.body.data) ? ownerList.body.data : [];
      const updatedPair = edit.body.data as Pair | undefined;
      expect.soft(ownerList.status, "owner list after rename").toBe(200);
      expect.soft(ownerRows.map(leg => leg?.id).sort()).toEqual([pair.outflow.id, pair.inflow.id].sort());
      for (const side of ["outflow", "inflow"] as const) {
        const label = `owner list ${side}`;
        const leg = ownerRows.find(row => row?.id === pair[side].id);
        expect.soft(leg, label).toMatchObject({ name: renamed, amount: native[side] });
        expectOwnerEditFields(leg, terms, side, label);
        const version = leg?.updatedAt;
        expect.soft(transferVersion.safeParse(version).success, `${label}: usable edit version`).toBe(true);
        expect.soft(version, `${label}: renamed version`).toBe(updatedPair?.[side]?.updatedAt);
        expect.soft(Date.parse(version ?? ""), `${label}: newer than creation`).toBeGreaterThan(Date.parse(pair[side].updatedAt));
      }
    }, 30_000,
  );

  it("exposes a typed correct base amount or no conversion field on each owner response", async () => {
    const terms = await transferTerms("shared");
    const created = await post(terms).expect(201);
    const pair: Pair = created.body.data;
    const replay = await post(terms);
    const edit = await rename(pair, terms);
    const [outflow, inflow] = await Promise.all([detail(owner(), pair.outflow.id), detail(owner(), pair.inflow.id)]);

    for (const [label, response, status] of [
      ["POST", created, 201], ["POST replay", replay, 200], ["paired PUT", edit, 200],
    ] as const) {
      expect.soft(response.status, label).toBe(status);
      const result = response.body.data as Pair | undefined;
      expectOwnerLeg(result?.outflow, pair, "outflow", `${label} outflow`);
      expectOwnerLeg(result?.inflow, pair, "inflow", `${label} inflow`);
    }
    for (const [side, response] of [["outflow", outflow], ["inflow", inflow]] as const) {
      const label = `GET ${side}`;
      const leg = response.body.data as Leg | undefined;
      expect.soft(response.status, label).toBe(200);
      expectOwnerLeg(leg, pair, side, label);
      expectOwnerEditFields(leg, terms, side, label);
    }
  }, 30_000);

  it.each(["private source", "private destination"] as const)(
    "protects rule dry-run proposals before and after a versioned transfer rename (%s)", async privacy => {
      const terms = await transferTerms(privacy);
      const peer = await signedPeer();
      const pair: Pair = (await post(terms).expect(201)).body.data;
      const visible: Side = privacy === "private source" ? "inflow" : "outflow";
      const hidden: Side = visible === "outflow" ? "inflow" : "outflow";
      const hiddenAccountId = hidden === "outflow" ? terms.fromAccountId : terms.toAccountId;
      const hiddenCurrencyField = hidden === "outflow" ? "fxBaseCurrency" : "fxQuoteCurrency";
      const proposedName = "Synthetic rule proposal";
      const { app, headers, householdId } = owner();

      // Author after the transfer so neither rule can change the pair on creation.
      async function authorRule(amount: string) {
        const authored = await request(app).post("/api/rules").set(headers).send({
          name: `NEW-35 preview ${amount}`,
          conditions: [{ type: "amount", operator: "equals", value: amount }],
          actions: [{ type: "rename_merchant", value: proposedName }], applyToPast: false,
        }).expect(201);
        expect(authored.body.data.rule.applyToPast).toBe(false);
        return z.string().uuid().parse(authored.body.data.rule.id);
      }

      const matchingRule = await authorRule(native[visible].amount);
      const nonmatchingRule = await authorRule(native[hidden].amount);
      const ruleIds = [matchingRule, nonmatchingRule];
      const evidence = async () => ({
        financial: await snapshot(),
        executions: await db.select().from(ruleExecutionLog)
          .where(inArray(ruleExecutionLog.ruleId, ruleIds)).orderBy(ruleExecutionLog.id),
        audits: await db.select().from(auditLogs).where(or(eq(auditLogs.householdId, householdId),
          inArray(auditLogs.entityId, [pair.outflow.id, pair.inflow.id, ...ruleIds]))).orderBy(auditLogs.id),
      });
      const dryRun = (ruleId: string, transactionId: string) => request(peer.app)
        .post(`/api/rules/${ruleId}/dry-run`).set(peer.headers).send({ transactionId });

      async function expectDryRunPhase(phase: string, storedName: string) {
        const before = await evidence();
        expectStored(before.financial, pair, terms, storedName);
        const matching = await dryRun(matchingRule, pair[visible].id);
        const nonmatching = await dryRun(nonmatchingRule, pair[visible].id);
        const hiddenMatch = await dryRun(matchingRule, pair[hidden].id);
        const hiddenMiss = await dryRun(nonmatchingRule, pair[hidden].id);
        const missing = await dryRun(matchingRule, randomUUID());

        expect.soft(matching.status, `${phase}: matching status`).toBe(200);
        expect.soft(matching.body, `${phase}: visible native amount matches`).toMatchObject({ success: true, data: { matches: true } });
        expect.soft(matching.body.data?.proposedUpdates, `${phase}: rename proposal`).toEqual({ name: proposedName });
        expect.soft(nonmatching.status, `${phase}: nonmatching status`).toBe(200);
        expect.soft(nonmatching.body, `${phase}: opposite native amount does not match`).toMatchObject({ success: true, data: {
          matches: false, linkGoalIds: [], proposedTagIds: [], proposedMerchantAliases: [],
          proposedSplits: [], blockedReferences: [],
        } });
        expect.soft(nonmatching.body.data?.proposedUpdates, `${phase}: no rename proposal`).toEqual({});
        expect.soft(missing.status, `${phase}: missing-leg status`).toBe(404);
        expect.soft(missing.body, `${phase}: missing-leg reply`).toMatchObject({ success: false, error: { code: "NOT_FOUND" } });
        // Only the time of the reply may differ.
        const refusal = { ...missing.body, error: { ...missing.body.error, timestamp: expect.any(String) } };
        for (const response of [hiddenMatch, hiddenMiss]) {
          expect.soft(response.status, `${phase}: hidden-leg status`).toBe(404);
          expect.soft(response.body, `${phase}: hidden leg is indistinguishable from missing`).toEqual(refusal);
        }

        for (const [probe, response] of [
          ["matching preview", matching], ["nonmatching preview", nonmatching],
          ["hidden leg under matching rule", hiddenMatch], ["hidden leg under nonmatching rule", hiddenMiss],
          ["missing leg", missing],
        ] as const) {
          const label = `${phase}: ${probe}`;
          // Follow the entire payload, including a nested transaction if the API chooses to return one.
          expectPrivateCounterpartSuppressed(response, label, pair[hidden].id, hiddenAccountId, hiddenCurrencyField);
          for (const field of ["fxBaseCurrency", "fxQuoteCurrency", "fxTimestamp", "fxSource", "transferAccountId", "transferTransactionId"]) {
            expect.soft(wireValues(response.body, field).filter(value => value != null), `${label}: ${field}`).toEqual([]);
          }
          const conversions = wireValues(response.body, "convertedAmount").filter(value => value != null);
          if (privacy === "private source") {
            expect.soft(conversions, `${label}: nested household conversion from the private source`).toEqual([]);
          } else {
            for (const value of conversions) expect.soft(value, `${label}: visible-source conversion`).toEqual(baseAmount);
          }
        }
        expect.soft(await evidence(), `${phase}: dry runs left financial rows, outbox, audit and rule execution log unchanged`)
          .toEqual(before);
      }

      await expectDryRunPhase("before rename", originalName);
      const edited = await rename(pair, terms).expect(200);
      expect(edited.body).toMatchObject({ success: true, data: {
        outflow: { id: pair.outflow.id }, inflow: { id: pair.inflow.id },
      } });
      await expectDryRunPhase("after rename", renamed);
      // The signed fixture's household cascade also removes the two authored rules and any execution rows.
    }, 30_000,
  );
});
