import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import request from "supertest";
import { and, eq, inArray } from "drizzle-orm";
import {
  accounts, auditLogs, goalAccountAssignments, goals,
  householdMembers, households, notifications, users,
} from "@shared/schema";
import { NOTIFICATION_TYPES } from "@shared/notificationTypes";
import { hashPassword } from "../../../auth";
import { db, pool } from "../../../db";
import { getTestApp } from "../../../__tests__/fixtures";
import { notificationService } from "../../../services/NotificationService";

type Member = { id: string; cookie: string };
const householdId = randomUUID();
const userIds: string[] = [];
const restrictedIds: string[] = [];
const title = "Synthetic previously shared goal";
const percent = 25.75;

let app: Awaited<ReturnType<typeof getTestApp>>;
let owner: Member;
let recipient: Member;
let permittedAdmin: Member;
let ownerNotice: string;
let adminNotice: string;
let weeklyNotice: string;
let originalRows: Array<typeof notifications.$inferSelect> = [];

async function addMember(role: "owner" | "member" | "admin"): Promise<Member> {
  const id = randomUUID();
  const email = "goal-notice-" + id + "@example.invalid";
  const password = randomUUID() + "-A9!";
  userIds.push(id);
  await db.insert(users).values({
    id, email, username: "goal-notice-" + id, passwordHash: await hashPassword(password), emailVerified: true,
  });
  await db.insert(householdMembers).values({ householdId, userId: id, role });
  const login = await request(app).post("/api/auth/login").send({ email, password }).expect(200);
  return { id, cookie: (login.headers["set-cookie"] as unknown as string[]).join("; ") };
}

function as(member: Member) {
  const sign = <T extends request.Test>(req: T) => req.set("Cookie", member.cookie)
    .set("X-Capital-Subject", member.id).set("X-Capital-Household", householdId);
  return {
    get: (path: string) => sign(request(app).get(path)),
    put: (path: string) => sign(request(app).put(path)),
    delete: (path: string) => sign(request(app).delete(path)),
  };
}

async function createGoal(name: string) {
  const accountId = randomUUID();
  const goalId = randomUUID();
  await db.insert(accounts).values({
    id: accountId, householdId, ownerUserId: owner.id, name, type: "savings",
    initialBalance: "500.00", balance: "500.00", currency: "ZMW", isPrivate: false,
  });
  await db.insert(goals).values({
    id: goalId, householdId, name, type: "save_up", goalType: "other",
    targetAmount: "1000.00", currentAmount: "257.50", currency: "ZMW",
  });
  await db.insert(goalAccountAssignments).values({
    goalId, accountId, assignmentType: "partial_balance", partialAmount: "257.50", autoUpdate: false,
  });
  return { accountId, goalId };
}

// The retained rows are seeded as historical inbox records, without sending a notification.
async function storeNotice(user: Member, data: Partial<typeof notifications.$inferInsert>) {
  const id = randomUUID();
  await db.insert(notifications).values({
    id, userId: user.id, householdId,
    type: NOTIFICATION_TYPES.GOAL_PROGRESS, title, body: "Progress reached 25% for " + title,
    ...data,
  });
  return id;
}

const root = "/api/notifications";
const detail = (id: string) => root + "/" + id;
const inboxIds = (response: { body: { data: Array<{ id: string }> } }) =>
  response.body.data.map(({ id }) => id).sort();

beforeAll(async () => {
  app = await getTestApp();
  // Sent in the background after each sign-in, so it could land after the inbox is cleared below.
  vi.spyOn(notificationService, "triggerNewLogin").mockResolvedValue(undefined);
  await db.insert(households).values({ id: householdId, name: "Synthetic goal notices", currency: "ZMW" });
  owner = await addMember("owner");
  recipient = await addMember("member");
  permittedAdmin = await addMember("admin");
  await db.delete(notifications).where(inArray(notifications.userId, userIds));

  const affected = await createGoal(title);
  const sharedControl = await createGoal("Synthetic shared goal control");
  const bound = { actionUrl: "/goals/" + affected.goalId };
  restrictedIds.push(
    await storeNotice(recipient, { ...bound, metadata: { goalId: affected.goalId, milestone: 25, percentComplete: percent } }),
    await storeNotice(recipient, {
      ...bound, type: NOTIFICATION_TYPES.GOAL_ACHIEVED,
      body: "Goal completion for " + title, metadata: { goalId: affected.goalId, percentComplete: 100 },
    }),
    await storeNotice(recipient, {
      ...bound, title: "Goal deadline approaching", body: title + " is due soon",
      metadata: { goalId: affected.goalId, daysAway: 3, targetDate: "2099-01-01" },
    }),
    await storeNotice(recipient, {
      ...bound, isArchived: true, metadata: { goalId: affected.goalId, milestone: 50, percentComplete: 50 },
    }),
  );
  ownerNotice = await storeNotice(owner, { ...bound, metadata: { goalId: affected.goalId, percentComplete: percent } });
  adminNotice = await storeNotice(permittedAdmin, {
    title: "Visible shared goal", body: "Progress reached 25%",
    actionUrl: "/goals/" + sharedControl.goalId,
    metadata: { goalId: sharedControl.goalId, percentComplete: percent },
  });
  weeklyNotice = await storeNotice(permittedAdmin, {
    title: "Weekly goals check-in", body: "Save Up: 1/2 on track.",
    actionUrl: "/goals", metadata: { reportType: "weekly", saveUpTotal: 2, saveUpOnTrack: 1, weekKey: "2099-W01" },
  });
  originalRows = await db.select().from(notifications).where(inArray(notifications.id, restrictedIds));

  const viewer = as(recipient);
  const before = await viewer.get("/api/goals/" + affected.goalId).expect(200);
  expect(before.body.data).toMatchObject({ progressAvailability: "available" });
  const visible = await viewer.get(root).query({ includeArchived: "true" }).expect(200);
  expect(inboxIds(visible)).toEqual([...restrictedIds].sort());

  await as(owner).put("/api/accounts/" + affected.accountId).send({ isPrivate: true }).expect(200);
  const [membership] = await db.select({ role: householdMembers.role }).from(householdMembers)
    .where(and(eq(householdMembers.householdId, householdId), eq(householdMembers.userId, recipient.id)));
  expect(membership).toEqual({ role: "member" });
  const after = await viewer.get("/api/goals/" + affected.goalId).expect(200);
  expect(after.body.data).toMatchObject({
    id: affected.goalId, name: title, targetAmount: { amount: "1000.00", currency: "ZMW" },
    currentAmount: null, progressAvailability: "unavailable",
  });
}, 60_000);

afterAll(async () => {
  vi.restoreAllMocks();
  if (userIds.length > 0) await db.delete(notifications).where(inArray(notifications.userId, userIds));
  await db.delete(goals).where(eq(goals.householdId, householdId));
  await db.delete(accounts).where(eq(accounts.householdId, householdId));
  await db.delete(auditLogs).where(eq(auditLogs.householdId, householdId));
  await db.delete(householdMembers).where(eq(householdMembers.householdId, householdId));
  await db.delete(households).where(eq(households.id, householdId));
  for (const id of userIds) {
    await pool.query("DELETE FROM \"session\" WHERE sess->>'userId' = $1", [id]);
    await pool.query("DELETE FROM security_audit_logs WHERE user_id = $1", [id]);
    await db.delete(auditLogs).where(eq(auditLogs.userId, id));
  }
  if (userIds.length > 0) await db.delete(users).where(inArray(users.id, userIds));
});

describe("retained goal notifications use current source authority", () => {
  it("withdraws the saved rows from list and unread count", async () => {
    const viewer = as(recipient);
    expect(inboxIds(await viewer.get(root).query({ includeArchived: "true" }).expect(200))).toEqual([]);
    expect((await viewer.get(root + "/unread-count").expect(200)).body.data.count).toBe(0);
  });

  it("withholds detail, read and archive without modifying the stored notices", async () => {
    const viewer = as(recipient);
    for (const id of restrictedIds) {
      await viewer.get(detail(id)).expect(404);
      await viewer.put(detail(id) + "/read").expect(404);
      await viewer.delete(detail(id)).expect(404);
    }
    const persisted = await db.select().from(notifications).where(inArray(notifications.id, restrictedIds));
    expect(persisted).toHaveLength(originalRows.length);
    expect(persisted).toEqual(expect.arrayContaining(originalRows));
  });

  it("keeps hidden rows unchanged under read-all and batch actions", async () => {
    const viewer = as(recipient);
    expect((await viewer.put(root + "/read-all").expect(200)).body.data.count).toBe(0);
    expect((await viewer.put(root + "/batch-read").send({ notificationIds: restrictedIds }).expect(200)).body.data.count).toBe(0);
    expect((await viewer.delete(root + "/batch-archive").send({ notificationIds: restrictedIds }).expect(200)).body.data.count).toBe(0);
    const persisted = await db.select().from(notifications).where(inArray(notifications.id, restrictedIds));
    expect(persisted).toHaveLength(originalRows.length);
    expect(persisted).toEqual(expect.arrayContaining(originalRows));
  });

  it("keeps the source owner and permitted admin controls working", async () => {
    const ownerInbox = as(owner);
    expect(inboxIds(await ownerInbox.get(root).expect(200))).toEqual([ownerNotice]);
    expect((await ownerInbox.get(detail(ownerNotice)).expect(200)).body.data.metadata.percentComplete).toBe(percent);
    expect((await ownerInbox.put(detail(ownerNotice) + "/read").expect(200)).body.data.isRead).toBe(true);
    const adminInbox = as(permittedAdmin);
    expect(inboxIds(await adminInbox.get(root).expect(200))).toEqual([adminNotice, weeklyNotice].sort());
    await adminInbox.get(detail(adminNotice)).expect(200);
    expect((await adminInbox.delete(detail(adminNotice)).expect(200)).body.data.isArchived).toBe(true);
    // Weekly notices contain only saved cohort counts without per-goal source IDs.
    expect((await adminInbox.get(detail(weeklyNotice)).expect(200)).body.data.metadata.saveUpTotal).toBe(2);
  });
});
