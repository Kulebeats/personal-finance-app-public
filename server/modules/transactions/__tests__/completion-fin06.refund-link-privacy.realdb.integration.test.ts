/**
 * FIN-06 / R10.1: a member who cannot see one side of a link gets the answer
 * they would get if that side did not exist. Neither the refund limit, an edit
 * nor an unlink may reveal a hidden refund, its amount or that a link exists.
 */
import { randomUUID } from "node:crypto";
import type { Response } from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { a, actors, start, stop } from "../../tags/__tests__/completion-r04.tags.fixture";
import { inArray, sql } from "drizzle-orm";
import { accounts } from "@shared/schema";
import { db } from "../../../db";
import { clean, seed } from "../../budgets/__tests__/completion-fin06.linked-refund.fixture";
import {
  edit, hideAccount, linkAudits, linkRefund, posted, readRefunds, secondAccount, storedLinks, unlinkRefund, whileLinksAreHeld, zmw,
} from "./completion-fin06.refund-link.fixture";

/** Everything the caller can observe, without the ids and times that differ on every request. */
function observable(response: Response, ids: string[]) {
  const text = ids.reduce((body, id, index) => body.replaceAll(id, `row-${index}`), JSON.stringify(response.body));
  return { status: response.status, body: text.replaceAll(/"\d{4}-\d{2}-\d{2}T[^"]*"/g, '"time"') };
}

/** The member's own expense; `hidden` adds the owner's refund of 60.00, whose account then turns private. */
async function memberExpense(hidden: boolean) {
  const original = await posted("expense", "100.00");
  if (!hidden) return { original, refund: undefined };
  const accountId = await secondAccount(), refund = await posted("income", "60.00", { role: "owner", accountId });
  await linkRefund(refund, original, "owner").expect(200);
  await hideAccount(accountId);
  return { original, refund };
}

/** The member's own refund of 25.00; `hidden` links it to the owner's expense, whose account then turns private. */
async function memberRefund(hidden: boolean) {
  const refund = await posted("income", "25.00");
  if (!hidden) return { refund, original: undefined };
  const accountId = await secondAccount(), original = await posted("expense", "70.00", { role: "owner", accountId });
  await linkRefund(refund, original).expect(200);
  await hideAccount(accountId);
  return { refund, original };
}

describe("FIN-06 refund link privacy", () => {
  beforeAll(start, 30_000);
  beforeEach(seed);
  afterAll(async () => { await clean(); await stop(); });

  it("gives another member's private row and a random id the same answer on either side", async () => {
    const mine = { expense: await posted("expense", "100.00"), income: await posted("income", "25.00") };
    const hidden = { expense: await posted("expense", "100.00", { role: "owner", isPrivate: true }),
      income: await posted("income", "25.00", { role: "owner", isPrivate: true }) };
    const random = randomUUID();
    const answers = async (attempt: (id: string) => PromiseLike<Response>, id: string) =>
      [observable(await attempt(id), [id]), observable(await attempt(random), [random])];
    const attempts: Array<[(id: string) => PromiseLike<Response>, string]> = [
      [id => linkRefund(mine.income, id), hidden.expense],
      // A hidden row of the wrong type must not answer with the type rule.
      [id => linkRefund(mine.income, id), hidden.income],
      [id => linkRefund(id, mine.expense), hidden.income],
      [id => unlinkRefund(id, mine.expense), hidden.income],
      [id => readRefunds(id), hidden.expense],
    ];
    for (const [attempt, id] of attempts) {
      const [concealed, absent] = await answers(attempt, id);
      expect(concealed.status).toBe(404);
      expect(concealed).toEqual(absent);
    }
    expect(await storedLinks()).toEqual({});
  });

  it("refuses a shared row paired with a private one, in either direction", async () => {
    const shared = { expense: await posted("expense", "100.00"), income: await posted("income", "25.00") };
    const own = { expense: await posted("expense", "100.00", { isPrivate: true }), income: await posted("income", "25.00", { isPrivate: true }) };
    await linkRefund(own.income, shared.expense).expect(400);
    await linkRefund(shared.income, own.expense).expect(400);
    await linkRefund(own.income, own.expense).expect(200);
    expect(await storedLinks()).toEqual({ [own.income]: own.expense });
  });

  it("audits a private pair for its owner only, and shows a peer no hint of it", async () => {
    const original = await posted("expense", "100.00", { isPrivate: true }), refund = await posted("income", "25.00", { isPrivate: true });
    await linkRefund(refund, original).expect(200);
    await readRefunds(original, "owner").expect(404);
    await unlinkRefund(refund, original).expect(200);
    expect((await linkAudits(refund)).map(entry => [entry.action, entry.householdId, entry.userId]))
      .toEqual(["LINK", "UNLINK"].map(action => [action, null, actors.get("member")!.id]));
  });

  describe("after one side's account turns private", () => {
    /** Runs the same member action beside a hidden refund and beside none, and returns both answers. */
    async function compareExpense(action: (original: string) => Promise<[Response, string[]]>) {
      const seen = [];
      for (const hidden of [true, false]) {
        const pair = await memberExpense(hidden);
        const [response, others] = await action(pair.original);
        seen.push({ ...pair, answer: observable(response, [pair.original, ...others]) });
      }
      expect(seen[0].answer).toEqual(seen[1].answer);
      return { ...seen[0].answer, refund: seen[0].refund!, original: seen[0].original };
    }

    it("does not show the hidden refund on the expense", async () => {
      const { body, refund, original } = await compareExpense(async id => [await readRefunds(id).expect(200), []]);
      expect(JSON.parse(body).data).toEqual({ original: null, refunds: [] });
      // Its owner can still see both sides, and undo the link.
      expect((await readRefunds(original, "owner").expect(200)).body.data.refunds).toHaveLength(1);
      await unlinkRefund(refund, original, "owner").expect(200);
      expect(await storedLinks()).toEqual({});
    });

    it("does not let the refund limit reveal it: a refund that fits the visible room is accepted", async () => {
      const { status, refund } = await compareExpense(async id => {
        const own = await posted("income", "50.00");
        return [await linkRefund(own, id), [own]];
      });
      expect(status).toBe(200);
      expect(await storedLinks()).not.toHaveProperty(refund);
      expect((await linkAudits(refund)).at(-1)).toMatchObject({ action: "UNLINK", householdId: null });
    });

    it("answers a refund over the whole expense with the same words, and keeps the hidden link", async () => {
      const { status, body, refund, original } = await compareExpense(async id => {
        const own = await posted("income", "100.01");
        return [await linkRefund(own, id), [own]];
      });
      expect(status).toBe(409);
      expect(body).not.toContain("60");
      expect(await storedLinks()).toEqual({ [refund]: original });
    });

    it.each<[string, object, boolean]>([
      ["below the hidden refund", { amount: zmw("50.00") }, false],
      ["above the hidden refund", { amount: zmw("90.00") }, true],
      ["to income", { type: "income" }, false],
      ["to private", { isPrivate: true }, true],
    ])("lets the member change the expense %s as if no refund existed", async (_name, change, kept) => {
      const { status, refund, original } = await compareExpense(async id => [await edit(id, change), []]);
      expect(status).toBe(200);
      expect(await storedLinks()).toEqual(kept ? { [refund]: original } : {});
      if (!kept) expect((await linkAudits(refund)).at(-1)).toMatchObject({ action: "UNLINK", householdId: null });
    });

    it.each<[string, (refund: string, original: string) => Promise<[Response, string[]]>, boolean]>([
      ["reading its refunds", async id => [await readRefunds(id), []], true],
      // Naming the hidden expense must read like naming one that does not exist.
      ["unlinking it", async (id, original) => [await unlinkRefund(id, original), []], true],
      ["changing its amount", async id => [await edit(id, { amount: zmw("20.00") }), []], false],
      ["linking it to a visible expense", async id => {
        const next = await posted("expense", "80.00");
        return [await linkRefund(id, next), [next]];
      }, false],
    ])("treats the member's refund of a hidden expense as unlinked when %s", async (_name, action, kept) => {
      const linked = await memberRefund(true), plain = await memberRefund(false);
      const [concealed, others] = await action(linked.refund, linked.original!),
        [absent, plainOthers] = await action(plain.refund, randomUUID());
      expect(concealed.status).toBe(200);
      expect(observable(concealed, [linked.refund, ...others])).toEqual(observable(absent, [plain.refund, ...plainOthers]));
      expect((await storedLinks())[linked.refund] === linked.original).toBe(kept);
      // The household's own trail shows only links it could see; the release is audited privately.
      expect((await linkAudits(linked.refund)).filter(entry => entry.householdId === a).map(entry => entry.action))
        .toEqual(["LINK", ...others.map(() => "LINK")]);
    });
  });

  describe("for a member who still sees both sides", () => {
    /** The owner's shared expense of 100.00, refunded 60.00 on an account only the owner can see now. */
    async function mixedPair() {
      const accountId = await secondAccount(), original = await posted("expense", "100.00", { role: "owner" });
      const refund = await posted("income", "60.00", { role: "owner", accountId });
      await linkRefund(refund, original, "owner").expect(200);
      await hideAccount(accountId);
      return { original, refund };
    }

    it.each<[string, "original" | "refund", object]>([
      ["the expense below the refund", "original", { amount: zmw("59.99") }],
      ["the expense to income", "original", { type: "income" }],
      ["the refund's amount", "refund", { amount: zmw("50.00") }],
      ["the refund to an expense", "refund", { type: "expense" }],
    ])("refuses to change %s instead of dropping the link", async (_name, side, change) => {
      const pair = await mixedPair();
      expect((await edit(pair[side], change, "owner").expect(409)).body.error.code).toBe("REFUND_LINKED");
      expect(await storedLinks()).toEqual({ [pair.refund]: pair.original });
    });

    it("counts the refund they see towards the limit", async () => {
      const { original, refund } = await mixedPair(), next = await posted("income", "50.00", { role: "owner" });
      expect((await linkRefund(next, original, "owner").expect(409)).body.error.code).toBe("REFUND_EXCEEDS_ORIGINAL");
      expect(await storedLinks()).toEqual({ [refund]: original });
    });

    it("refuses a second original for a refund whose first they see", async () => {
      const { original, refund } = await mixedPair();
      const next = await posted("expense", "80.00", { role: "owner", isPrivate: true });
      expect((await linkRefund(refund, next, "owner").expect(409)).body.error.code).toBe("REFUND_LINKED");
      expect(await storedLinks()).toEqual({ [refund]: original });
    });

    it("lets them make the expense private too, which brings the two sides together", async () => {
      const { original, refund } = await mixedPair();
      await edit(original, { isPrivate: true }, "owner").expect(200);
      expect(await storedLinks()).toEqual({ [refund]: original });
    });
  });

  it.each(["refund", "original"] as const)("reads the %s and its link at one moment, across a privacy change", async (side) => {
    const [refundAccount, originalAccount] = [await secondAccount(), await secondAccount()];
    const pair = { original: await posted("expense", "100.00", { role: "owner", accountId: originalAccount }),
      refund: await posted("income", "60.00", { role: "owner", accountId: refundAccount }) };
    await linkRefund(pair.refund, pair.original, "owner").expect(200);
    await hideAccount(side === "refund" ? originalAccount : refundAccount);
    // One commit swaps which side is hidden, so the member can never see both.
    const response = await whileLinksAreHeld(() => readRefunds(pair[side]), () => db.update(accounts)
      .set({ isPrivate: sql`not ${accounts.isPrivate}`, ownerUserId: actors.get("owner")!.id })
      .where(inArray(accounts.id, [refundAccount, originalAccount])));
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual({ original: null, refunds: [] });
    await readRefunds(pair[side]).expect(404);
  });
});
