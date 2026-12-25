/**
 * NEW-32/NEW-35: the Transactions page's CSV holds every matching row the member
 * can see, names each amount's currency, needs the export permission and is audited.
 */
import { randomUUID } from "node:crypto";
import { parse } from "csv-parse/sync";
import { and, eq } from "drizzle-orm";
import request from "supertest";
import { afterAll, beforeAll, expect, it } from "vitest";
import { auditLogs, householdMembers, transactions, users } from "@shared/schema";
import { createSignedHousehold, insertAccount, type SignedHousehold } from "../../../__tests__/signed-household-fixture";
import { db } from "../../../db";

const PRIVATE_NAME = "Synthetic peer secret";
const RENT_ROWS = 120; // More than the list returns at once.
let actor: SignedHousehold;
let peerId: string;

const download = (query = "") => request(actor.app).get(`/api/transactions/export${query}`).set(actor.headers);
const readAudits = () => db.select({ householdId: auditLogs.householdId, entityId: auditLogs.entityId, details: auditLogs.details })
  .from(auditLogs).where(and(eq(auditLogs.userId, actor.userId), eq(auditLogs.entityType, "data_export")));

beforeAll(async () => {
  actor = await createSignedHousehold("new32-list-csv", "ZMW");
  peerId = randomUUID();
  await db.insert(users).values({ id: peerId, email: `peer-${peerId}@example.invalid`, username: `peer-${peerId}`,
    passwordHash: "synthetic", emailVerified: true });
  await db.insert(householdMembers).values({ householdId: actor.householdId, userId: peerId, role: "member" });
  const kwacha = await insertAccount(actor, { name: "Everyday" });
  const dollars = await insertAccount(actor, { name: "Dollars", currency: "USD" });
  const row = { householdId: actor.householdId, ownerUserId: actor.userId, accountId: kwacha, currency: "ZMW",
    type: "expense" as const, date: "2026-02-01", amount: "10.50" };
  await db.insert(transactions).values([
    ...Array.from({ length: RENT_ROWS }, (_, index) => ({ ...row, name: `Rent ${index}` })),
    { ...row, accountId: dollars, currency: "USD", name: "=1+1", amount: "7.00", date: "2026-02-02" },
    { ...row, ownerUserId: peerId, name: PRIVATE_NAME, isPrivate: true },
  ]);
}, 30_000);

afterAll(async () => {
  await actor.cleanup();
  await db.delete(users).where(eq(users.id, peerId));
});

it("holds every visible row once with its currency, and records one audit", async () => {
  const exported = await download().expect(200);
  expect(exported.headers["content-type"]).toMatch(/^text\/csv\b/);
  expect(exported.headers["content-disposition"]).toBe('attachment; filename="transactions.csv"');
  expect(exported.text).not.toContain(PRIVATE_NAME);

  const [header, first, ...rent] = parse(exported.text) as string[][];
  expect(header).toEqual(["Date", "Name", "Amount", "Currency", "Type", "Category", "Account", "Notes", "Reviewed"]);
  expect(first).toEqual(["2026-02-02", "'=1+1", "7.00", "USD", "expense", "", "Dollars", "", "No"]);
  expect(rent.map(cells => cells[1]).sort()).toEqual(Array.from({ length: RENT_ROWS }, (_, index) => `Rent ${index}`).sort());
  expect(rent.every(cells => cells[2] === "10.50" && cells[3] === "ZMW")).toBe(true);
  expect(await readAudits()).toEqual([{ householdId: null, entityId: actor.householdId,
    details: { exportType: "transaction_list", fileFormat: "csv", recordCount: RENT_ROWS + 1 } }]);
});

it("applies the list's filters and refuses one that is not valid", async () => {
  const filtered = await download("?search=Rent%207&startDate=2026-02-01&endDate=2026-02-01").expect(200);
  expect((parse(filtered.text) as string[][]).slice(1).map(cells => cells[1]).sort())
    .toEqual(["Rent 7", ...Array.from({ length: 10 }, (_, index) => `Rent 7${index}`)].sort());
  await download("?startDate=2026-02-30").expect(400);
});

it("refuses a member who may only view, and records no export", async () => {
  const before = await readAudits();
  const setRole = (role: "owner" | "view_only") => db.update(householdMembers).set({ role })
    .where(and(eq(householdMembers.householdId, actor.householdId), eq(householdMembers.userId, actor.userId)));
  await setRole("view_only");
  try {
    const refused = await download().expect(403);
    expect(refused.text).not.toContain("Rent");
    expect(await readAudits()).toEqual(before);
  } finally { await setRole("owner"); }
});
