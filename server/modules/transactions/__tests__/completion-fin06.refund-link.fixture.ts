import { randomUUID } from "node:crypto";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import { accounts, auditLogs, transactionRefundLinks } from "@shared/schema";
import { db, pool } from "../../../db";
import { a, actors, app, ids, type Role } from "../../tags/__tests__/completion-r04.tags.fixture";

type Verb = "get" | "put" | "post" | "delete";
const call = (verb: Verb, path: string, role: Role) => request(app)[verb](`/api/transactions${path}`)
  .set("Cookie", actors.get(role)!.cookie).set("X-Capital-Subject", actors.get(role)!.id).set("X-Capital-Household", a);

export const linkRefund = (refund: string, original: string, role: Role = "member") =>
  call("put", `/${refund}/refund-of`, role).send({ originalTransactionId: original });
export const unlinkRefund = (refund: string, role: Role = "member") => call("delete", `/${refund}/refund-of`, role);
export const readRefunds = (id: string, role: Role = "member") => call("get", `/${id}/refunds`, role);
export const edit = (id: string, body: object, role: Role = "member") => call("put", `/${id}`, role).send(body);
export const remove = (id: string, role: Role = "member") => call("delete", `/${id}`, role);
export const zmw = (amount: string) => ({ amount, currency: "ZMW" });

/** Created through the API, so the row carries a posting receipt and its amount can be edited. */
export async function posted(type: "expense" | "income", amount: string, options: {
  role?: Role; accountId?: string; isPrivate?: boolean } = {}): Promise<string> {
  const response = await call("post", "", options.role ?? "member").send({ accountId: options.accountId ?? ids.sharedAccount,
    amount: zmw(amount), type, date: "2026-09-10", name: `Synthetic FIN-06 ${type}`, isPrivate: options.isPrivate }).expect(201);
  return response.body.data.id;
}

/** Starts shared; `hideAccount` later gives every row on it an owner-only audience. */
export async function secondAccount(): Promise<string> {
  const id = randomUUID();
  await db.insert(accounts).values({ id, householdId: a, name: "Synthetic FIN-06 second account", type: "checking",
    currency: "ZMW", initialBalance: "1000.00", balance: "1000.00", isPrivate: false, ownerUserId: actors.get("owner")!.id });
  return id;
}
export const hideAccount = (id: string, role: Role = "owner") => db.update(accounts)
  .set({ isPrivate: true, ownerUserId: actors.get(role)!.id }).where(eq(accounts.id, id));

/** Every stored link of the household, as refund id to original id. */
export async function storedLinks(): Promise<Record<string, string>> {
  const rows = await db.select().from(transactionRefundLinks).where(eq(transactionRefundLinks.householdId, a));
  return Object.fromEntries(rows.map(link => [link.refundTransactionId, link.originalTransactionId]));
}

export async function linkAudits(refund: string) {
  return db.select({ action: auditLogs.action, householdId: auditLogs.householdId, userId: auditLogs.userId, details: auditLogs.details })
    .from(auditLogs).where(and(eq(auditLogs.entityType, "transaction"), eq(auditLogs.entityId, refund),
      inArray(auditLogs.action, ["LINK", "UNLINK"]))).orderBy(auditLogs.createdAt, auditLogs.id);
}

const LOCK_WAIT_MS = 10_000, POLL_MS = 25;
/** Holds one transaction row until `writers` requests wait on a lock, so they really do overlap. */
export async function whileRowIsHeld<T>(id: string, writers: Array<() => PromiseLike<T>>): Promise<T[]> {
  const holder = await pool.connect();
  try {
    await holder.query("BEGIN");
    await holder.query("SELECT 1 FROM transactions WHERE id = $1 FOR UPDATE", [id]);
    const running = writers.map(writer => Promise.resolve(writer()));
    const deadline = Date.now() + LOCK_WAIT_MS;
    let waiting = 0;
    while (waiting < writers.length && Date.now() < deadline) {
      const { rows } = await pool.query<{ waiting: number }>(`SELECT count(*)::int AS waiting FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`);
      waiting = rows[0].waiting;
      if (waiting < writers.length) await new Promise(resolve => setTimeout(resolve, POLL_MS));
    }
    await holder.query("COMMIT");
    const results = await Promise.all(running);
    if (waiting < writers.length) throw new Error(`Only ${waiting} of ${writers.length} writers waited on the held row`);
    return results;
  } finally {
    // Destroyed, so a failed wait can never return an open transaction to the pool.
    holder.release(true);
  }
}
