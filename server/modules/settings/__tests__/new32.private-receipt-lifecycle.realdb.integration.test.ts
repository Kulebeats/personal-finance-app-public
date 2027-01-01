import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, inArray, or } from "drizzle-orm";
import { expect, it, vi } from "vitest";
import { accounts, auditLogs, householdMembers, households, merchants, outboxEvents, pendingReceipts, transactions, users } from "@shared/schema";
import { resolveImplicitHouseholdContext, type HouseholdContext } from "../../../core/authz/implicit-household-context";
import { db } from "../../../db";
import { receiptRepository } from "../../../repositories/ReceiptRepository";
import { receiptService } from "../../../services/ReceiptService";
import { optInToReceiptAutomation, qualifiedOcr } from "../../receipts/__tests__/receipt-automation.fixture";
import { eraseAccount } from "../settings.account-deletion.service";

const date = "2026-11-10";
const merchantName = "Synthetic Queue Merchant";

function user() {
  const id = randomUUID();
  return { id, email: `new32-receipt-${id}@example.invalid`, username: `new32-receipt-${id}`,
    passwordHash: `unusable-${id}`, emailVerified: true };
}

function fixture() {
  return {
    householdId: randomUUID(), accountId: randomUUID(), owner: user(), merchantId: randomUUID(),
    manual: { receiptId: randomUUID(), transactionId: randomUUID(), amount: "62.00", merchant: "Synthetic Manual Purchase" },
    foreground: { receiptId: randomUUID(), transactionId: randomUUID(), amount: "25.00", merchant: "Synthetic Signed Shop" },
    queued: { receiptId: randomUUID(), transactionId: randomUUID(), amount: "47.50", merchant: merchantName },
  };
}

type Fixture = ReturnType<typeof fixture>;
type Pair = Fixture["foreground"];
const receiptPairs = (seed: Fixture) => [seed.manual, seed.foreground, seed.queued];

function posting(seed: Fixture, pair: Pair, name = pair.merchant): typeof transactions.$inferInsert {
  return {
    id: pair.transactionId, householdId: seed.householdId, accountId: seed.accountId, ownerUserId: seed.owner.id,
    date, name, amount: pair.amount, currency: "ZMW", type: "expense", isPrivate: true,
  };
}

function storeOcr(actor: HouseholdContext, pair: Pair) {
  const { confidence, rawText, allowAutomaticMatch, ...terms } = qualifiedOcr(pair.amount, date);
  return receiptService.storeOcrResults(pair.receiptId, actor, { ...terms, merchantName: pair.merchant },
    confidence, rawText, undefined, allowAutomaticMatch);
}

async function readFixture(seed: Fixture) {
  const receiptIds = receiptPairs(seed).map(pair => pair.receiptId);
  const transactionIds = receiptPairs(seed).map(pair => pair.transactionId);
  return {
    household: await db.select().from(households).where(eq(households.id, seed.householdId)),
    members: await db.select().from(householdMembers).where(eq(householdMembers.householdId, seed.householdId))
      .orderBy(householdMembers.userId),
    account: await db.select().from(accounts).where(eq(accounts.id, seed.accountId)),
    receipts: await db.select().from(pendingReceipts).where(inArray(pendingReceipts.id, receiptIds)).orderBy(pendingReceipts.id),
    postings: await db.select().from(transactions).where(inArray(transactions.id, transactionIds)).orderBy(transactions.id),
    merchant: await db.select().from(merchants).where(eq(merchants.id, seed.merchantId)),
    links: await db.select().from(auditLogs).where(and(eq(auditLogs.entityType, "receipt"), eq(auditLogs.action, "LINK"),
      inArray(auditLogs.entityId, receiptIds))).orderBy(auditLogs.id),
    outbox: await db.select().from(outboxEvents).where(inArray(outboxEvents.aggregateId, transactionIds)).orderBy(outboxEvents.id),
  };
}

function merchantUpdates(seed: Fixture) {
  return db.select().from(auditLogs).where(and(eq(auditLogs.entityType, "transaction"), eq(auditLogs.action, "UPDATE"),
    eq(auditLogs.entityId, seed.queued.transactionId))).orderBy(auditLogs.id);
}

function expectLinks(seed: Fixture, snapshot: Awaited<ReturnType<typeof readFixture>>) {
  expect(snapshot.links.length).toBe(3);
  const completedOcr = { ocrStatus: "completed", ocrConfidence: "90.00" };
  for (const [label, pair, userId, details, ocr] of [
    ["manual", seed.manual, seed.owner.id, {}, { ocrStatus: "pending", ocrConfidence: null, ocrData: null }],
    ["foreground OCR", seed.foreground, seed.owner.id, { method: "auto" }, completedOcr],
    ["queue", seed.queued, null, { source: "receipts.match" }, completedOcr],
  ] as const) {
    expect(snapshot.receipts.find(row => row.id === pair.receiptId)).toMatchObject({
      householdId: seed.householdId, uploadedBy: seed.owner.id, ...ocr,
      matchStatus: "matched", matchedTransactionId: pair.transactionId,
    });
    expect(snapshot.postings.find(row => row.id === pair.transactionId)).toMatchObject({
      householdId: seed.householdId, accountId: seed.accountId, ownerUserId: seed.owner.id, isPrivate: true,
      amount: pair.amount, currency: "ZMW", type: "expense",
    });
    const link = snapshot.links.find(row => row.entityId === pair.receiptId);
    expect(link?.householdId === null && link.userId === userId &&
      isDeepStrictEqual(link.details, { transactionId: pair.transactionId, ...details }), `${label} LINK audience and metadata`).toBe(true);
  }
  expect(snapshot.postings.find(row => row.id === seed.queued.transactionId))
    .toMatchObject({ name: merchantName, merchantId: seed.merchantId });
}

it("retains real private receipt LINK audits on peer erasure and purges them on last-member erasure", async () => {
  const home = fixture(), bystander = fixture(), peer = user();
  const fixtures = [home, bystander];
  const householdIds = fixtures.map(seed => seed.householdId);
  const userIds = [...fixtures.map(seed => seed.owner.id), peer.id];
  const pairs = fixtures.flatMap(receiptPairs);
  const receiptIds = pairs.map(pair => pair.receiptId);
  const transactionIds = pairs.map(pair => pair.transactionId);
  const queueHouseholds = new Map<string, string>(fixtures.map(seed => [seed.queued.receiptId, seed.householdId]));

  // Receipt placeholders have no storage paths or objects. Use the supported no-log test mode.
  vi.stubEnv("AUTHORITY_LOG_DIR", "");
  try {
    await db.transaction(async tx => {
      await tx.insert(users).values([...fixtures.map(seed => seed.owner), peer]);
      await tx.insert(households).values(householdIds.map(id => ({ id, name: "Synthetic NEW-32 receipts", currency: "ZMW" })));
      await tx.insert(householdMembers).values([
        ...fixtures.map(seed => ({ householdId: seed.householdId, userId: seed.owner.id, role: "owner" as const })),
        { householdId: home.householdId, userId: peer.id, role: "member" },
      ]);
      await tx.insert(accounts).values(fixtures.map(seed => ({ id: seed.accountId, householdId: seed.householdId,
        ownerUserId: seed.owner.id, name: "Synthetic checking", type: "checking" as const, currency: "ZMW" })));
      await tx.insert(transactions).values(fixtures.flatMap(seed => [posting(seed, seed.manual), posting(seed, seed.foreground)]));
      await tx.insert(pendingReceipts).values(fixtures.flatMap(seed => receiptPairs(seed).map(pair => ({
        id: pair.receiptId, householdId: seed.householdId, uploadedBy: seed.owner.id,
        filename: "synthetic.png", originalFilename: "synthetic.png", mimeType: "image/png", size: 10, storagePath: "",
      }))));
    });

    for (const seed of fixtures) {
      const actor = await resolveImplicitHouseholdContext(seed.owner.id);
      if (actor?.householdId !== seed.householdId || actor.role !== "owner") throw new Error("Missing seeded owner grant");
      expect(await receiptService.linkReceiptToTransaction(seed.manual.receiptId, seed.manual.transactionId,
        actor.householdId, actor.userId)).toBe(true);
      await optInToReceiptAutomation(actor.userId);
      expect(await storeOcr(actor, seed.foreground)).toEqual({ matched: true, transactionId: seed.foreground.transactionId });
      // Store verifiable OCR through the real writer before this receipt's expense exists.
      expect(await storeOcr(actor, seed.queued)).toMatchObject({ matched: false });
    }

    await db.transaction(async tx => {
      await tx.insert(merchants).values(fixtures.map(seed => ({ id: seed.merchantId, householdId: seed.householdId, name: merchantName })));
      await tx.insert(transactions).values(fixtures.map(seed => posting(seed, seed.queued, merchantName.toUpperCase())));
      await tx.update(pendingReceipts).set({ nextMatchAt: new Date(0) })
        .where(inArray(pendingReceipts.id, [...queueHouseholds.keys()]));
    });

    // Keep the real due/consent query, then restrict the rows handed to the real queue callback.
    const findDue = receiptRepository.findForMatching.bind(receiptRepository);
    const scope = vi.spyOn(receiptRepository, "findForMatching").mockImplementation(async limit =>
      (await findDue(limit)).filter(row => queueHouseholds.get(row.id) === row.householdId));
    try {
      expect(await receiptService.processMatchingQueue()).toEqual({ processed: 2, matched: 2, failed: 0 });
      expect(await receiptService.processMatchingQueue()).toEqual({ processed: 0, matched: 0, failed: 0 });
    } finally {
      scope.mockRestore();
    }

    const [matchedHome, matchedBystander] = await Promise.all([readFixture(home), readFixture(bystander)]);
    expectLinks(home, matchedHome);
    expectLinks(bystander, matchedBystander);
    const [homeUpdates, otherUpdates] = await Promise.all([merchantUpdates(home), merchantUpdates(bystander)]);
    for (const [seed, updates] of [[home, homeUpdates], [bystander, otherUpdates]] as const) {
      const [update] = updates;
      const details = {
        operation: "receiptMatch", source: "receipts.match", receiptId: seed.queued.receiptId,
        changes: { name: { before: merchantName.toUpperCase(), after: merchantName }, merchantId: { before: null, after: seed.merchantId } },
      };
      expect(updates.length === 1 && update.userId === null && update.householdId === null &&
        isDeepStrictEqual(update.details, details), "private queued merchant UPDATE at match").toBe(true);
    }

    expect(await eraseAccount({ userId: peer.id, userEmail: peer.email, householdId: home.householdId }))
      .toEqual({ householdDeleted: false });
    const afterPeer = await readFixture(home);
    expect(afterPeer.members).toMatchObject([{ userId: home.owner.id, role: "owner" }]);
    expect(isDeepStrictEqual(afterPeer, { ...matchedHome, members: matchedHome.members.filter(row => row.userId !== peer.id) }),
      "home receipt evidence unchanged after peer erasure").toBe(true);
    expect(isDeepStrictEqual(await merchantUpdates(home), homeUpdates), "home merchant UPDATE unchanged after peer erasure").toBe(true);
    expect(isDeepStrictEqual(await readFixture(bystander), matchedBystander), "bystander unchanged after peer erasure").toBe(true);
    expect(isDeepStrictEqual(await merchantUpdates(bystander), otherUpdates), "bystander UPDATE unchanged after peer erasure").toBe(true);

    expect(await eraseAccount({ userId: home.owner.id, userEmail: home.owner.email, householdId: home.householdId }))
      .toEqual({ householdDeleted: true });
    expect(Object.values(await readFixture(home)).every(rows => rows.length === 0), "home receipt evidence purged").toBe(true);
    const oldLinks = await db.select({ id: auditLogs.id }).from(auditLogs)
      .where(inArray(auditLogs.id, matchedHome.links.map(row => row.id)));
    expect(oldLinks.length, "original home LINK audit IDs removed").toBe(0);
    const oldUpdate = await db.select({ id: auditLogs.id }).from(auditLogs)
      .where(eq(auditLogs.id, homeUpdates[0].id));
    expect(oldUpdate.length, "original private receipt-match UPDATE audit ID removed").toBe(0);
    expect(isDeepStrictEqual(await readFixture(bystander), matchedBystander), "bystander unchanged after last-member erasure").toBe(true);
    expect(isDeepStrictEqual(await merchantUpdates(bystander), otherUpdates), "bystander UPDATE unchanged after last-member erasure").toBe(true);
  } finally {
    vi.unstubAllEnvs();
    await db.transaction(async tx => {
      await tx.delete(auditLogs).where(or(inArray(auditLogs.entityId, [...receiptIds, ...transactionIds, ...userIds]),
        inArray(auditLogs.householdId, householdIds), inArray(auditLogs.userId, userIds)));
      await tx.delete(pendingReceipts).where(inArray(pendingReceipts.id, receiptIds));
      await tx.delete(households).where(inArray(households.id, householdIds));
      await tx.delete(users).where(inArray(users.id, userIds));
    });
  }
}, 40_000);
