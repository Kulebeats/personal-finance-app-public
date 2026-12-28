import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Route } from "@playwright/test";
import type { HouseholdMemberDto } from "@shared/household-members";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";

/**
 * AH-05: the membership journeys through the real UI, each read back from the
 * database.
 *
 * 1. An owner invites someone; the invitee opens /invite/:code signed out,
 *    signs in through the page's own link, comes back and accepts; then leaves
 *    the household from Settings > Members.
 * 2. An owner hands the household to a member; the roles swap (the old owner
 *    becomes an admin).
 * 3. An owner grants View Only access to a member and reloads the roster.
 *
 * The invite code only leaves the server by e-mail and this profile has no
 * mail sink, so the spec reads the stored code of the invitation the UI just
 * created. That proves the accept page and endpoint, not delivery (AH-03).
 *
 * QA-01 / R20.2: mutation checks rewrite the invite to another valid address
 * and the role change to Professional. Each read-back checks the stored value.
 * The accept and the ownership transfer carry only a code or a member's id,
 * which the server refuses when changed.
 */
const INVITE: SubmitStep = {
  name: "invite", method: "POST", path: "/api/household/invite", corruptField: "email",
  corruptWith: (email) => (typeof email === "string" ? `mutant-${email}` : undefined),
};
const MEMBER_ROLE: SubmitStep = {
  name: "household-member-role",
  method: "PUT",
  path: /^\/api\/household\/members\/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}\/role$/i,
  corruptField: "role",
  corruptWith: (role) => role === "view_only" ? "professional" : undefined,
};
interface SyntheticUser { id: string; email: string; password: string; name: string }

async function createUser(label: string): Promise<SyntheticUser> {
  return withFixtureClient(async (client, runId) => {
    const suffix = `${runId}-${randomUUID().slice(0, 8)}`;
    const email = `ah05-${label}-${suffix}@example.test`;
    const password = `Synthetic!9-${randomUUID()}`;
    const name = `Synthetic ${label} ${suffix.slice(-4)}`;
    const { rows: [user] } = await client.query<{ id: string }>(`INSERT INTO users
      (username, email, password_hash, full_name, display_name, timezone, email_verified)
      VALUES ($1, $2, $3, $4, $4, 'Africa/Lusaka', true) RETURNING id`,
    [`ah05-${label}-${suffix}`, email, await bcrypt.hash(password, 12), name]);
    return { id: user.id, email, password, name };
  });
}

async function membership(userId: string): Promise<{ household_id: string; role: string }[]> {
  return withFixtureClient(async (client) => (await client.query<{ household_id: string; role: string }>(
    "SELECT household_id, role FROM household_members WHERE user_id = $1", [userId])).rows);
}

function responseTo(page: Page, method: string, pathname: string) {
  return page.waitForResponse((response) =>
    response.request().method() === method && new URL(response.url()).pathname === pathname);
}

testWithMutants("an invitee accepts at /invite/:code, then leaves the household", { corrupt: [INVITE] }, async (page) => {
  const owner = await createCompletionFixture();
  const invitee = await createUser("invitee");
  await signInAs(page, owner);
  await page.goto("/settings/members");
  await page.getByRole("button", { name: "Add Member", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Invite a household member" });
  await dialog.getByLabel("Email address", { exact: true }).fill(invitee.email);
  const invited = await submitStep(page, INVITE, () => dialog.getByRole("button", { name: "Send invitation", exact: true }).click());
  expect(invited.status()).toBe(201);
  // Before the accept, which an invitation to another address would also fail.
  await readBack(INVITE, invitee.email, {
    api: async () => {
      const response = await page.request.get("/api/household/invitations");
      expect(response.status()).toBe(200);
      const body = await response.json() as { data: { invitations: { email: string }[] } };
      return body.data.invitations.map((invitation) => invitation.email).join(", ");
    },
    db: async () => withFixtureClient(async (client) => (await client.query<{ email: string }>(
      "SELECT email FROM household_invitations WHERE household_id = $1 AND accepted_at IS NULL",
      [owner.householdId])).rows.map((row) => row.email).join(", ")),
  });
  const inviteCode = await withFixtureClient(async (client) => (await client.query<{ invite_code: string }>(
    "SELECT invite_code FROM household_invitations WHERE household_id = $1 AND accepted_at IS NULL",
    [owner.householdId])).rows[0].invite_code);

  await page.context().clearCookies();
  await page.goto(`/invite/${inviteCode}`);
  await page.getByRole("link", { name: "Sign in", exact: true }).click();
  await page.getByLabel(/email/i).fill(invitee.email);
  await page.getByPlaceholder(/enter your password/i).fill(invitee.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL(`/invite/${inviteCode}`);
  await expect(page.getByText(invitee.email)).toBeVisible();

  const accepted = responseTo(page, "POST", "/api/household/invite/accept");
  await page.getByRole("button", { name: "Accept invitation", exact: true }).click();
  expect((await accepted).status()).toBe(200);
  await expect(page).toHaveURL("/");
  expect(await membership(invitee.id)).toEqual([{ household_id: owner.householdId, role: "member" }]);
  const acceptedBy = await withFixtureClient(async (client) => (await client.query<{ accepted_by: string }>(
    "SELECT accepted_by FROM household_invitations WHERE invite_code = $1", [inviteCode])).rows[0].accepted_by);
  expect(acceptedBy).toBe(invitee.id);

  await page.goto("/settings/members");
  await page.getByRole("button", { name: "Leave household", exact: true }).click();
  const left = responseTo(page, "POST", "/api/household/leave");
  await page.getByRole("alertdialog", { name: "Leave this household?" })
    .getByRole("button", { name: "Leave", exact: true }).click();
  expect((await left).status()).toBe(200);
  await expect.poll(() => membership(invitee.id)).toEqual([]);
  expect(await membership(owner.userId)).toEqual([{ household_id: owner.householdId, role: "owner" }]);
});

test("an owner transfers the household to a member and becomes an admin", async ({ page }) => {
  const owner = await createCompletionFixture();
  const member = await createUser("member");
  await withFixtureClient((client) => client.query(
    "INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')",
    [owner.householdId, member.id]));
  await signInAs(page, owner);
  await page.goto("/settings/members");

  await page.getByRole("button", { name: `Make ${member.name} the owner`, exact: true }).click();
  const transferred = responseTo(page, "POST", "/api/household/transfer-ownership");
  await page.getByRole("alertdialog", { name: "Transfer ownership?" })
    .getByRole("button", { name: "Transfer ownership", exact: true }).click();
  expect((await transferred).status()).toBe(200);

  expect(await membership(member.id)).toEqual([{ household_id: owner.householdId, role: "owner" }]);
  expect(await membership(owner.userId)).toEqual([{ household_id: owner.householdId, role: "admin" }]);
  await page.reload();
  await expect(page.getByRole("button", { name: `Make ${member.name} the owner` })).toHaveCount(0);
});

test("a signed member recovers the roster after the first load fails", async ({ page }) => {
  const owner = await createCompletionFixture();
  const member = await createUser("roster-retry");
  await withFixtureClient((client) => client.query(
    "INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')",
    [owner.householdId, member.id]));
  await signInAs(page, { ...owner, userId: member.id, email: member.email, password: member.password });

  const origin = new URL(page.url()).origin;
  const settingsPath = "/settings/members";
  const settingsUrl = `${origin}${settingsPath}`;
  const membersUrl = `${origin}/api/household/members`;
  const ownerName = "Synthetic Golden A";
  const alert = page.getByRole("alert").filter({ hasText: "Could not load members." });
  const retry = alert.getByRole("button", { name: "Retry", exact: true });
  let injectedFailures = 0;
  const failFirstRoster = async (route: Route) => {
    const request = route.request();
    if (request.method() !== "GET" || request.frame().url() !== settingsUrl || injectedFailures !== 0) {
      return route.fallback();
    }
    injectedFailures += 1;
    await route.fulfill({
      status: 503,
      json: { success: false, error: { code: "SYNTHETIC_ROSTER_FAILURE", message: "Synthetic roster outage" } },
    });
  };

  await page.route(membersUrl, failFirstRoster);
  try {
    const denied = page.waitForResponse(response => response.url() === membersUrl &&
      response.request().method() === "GET" && response.status() === 503);
    await page.goto(settingsPath);
    const response = await denied;
    expect(await response.request().headerValue("x-capital-subject")).toBe(member.id);
    expect(await response.request().headerValue("x-capital-household")).toBe(owner.householdId);
    await expect(alert).toBeVisible();
    await expect(retry).toBeEnabled();
    await expect(page.getByText("No members found in this household.", { exact: true })).toHaveCount(0);
    await expect(page.getByText(ownerName, { exact: true })).toHaveCount(0);
  } finally {
    await page.unroute(membersUrl, failFirstRoster);
  }
  expect(injectedFailures).toBe(1);

  const recovered = page.waitForResponse(response => response.url() === membersUrl &&
    response.request().method() === "GET");
  await retry.click();
  const response = await recovered;
  expect(response.status()).toBe(200);
  expect(await response.request().headerValue("x-capital-subject")).toBe(member.id);
  expect(await response.request().headerValue("x-capital-household")).toBe(owner.householdId);
  const body = await response.json() as { success: boolean; data: { members: HouseholdMemberDto[] } };
  expect(body.success).toBe(true);
  expect(body.data.members).toHaveLength(2);
  expect(body.data.members).toEqual(expect.arrayContaining([
    expect.objectContaining({ userId: owner.userId, name: ownerName, role: "owner" }),
    expect.objectContaining({ userId: member.id, name: member.name, role: "member" }),
  ]));
  for (const row of body.data.members) expect(row).not.toHaveProperty("email");

  const ownerLabel = page.getByText(ownerName, { exact: true });
  const memberLabel = page.getByText(member.name, { exact: true }).and(page.locator("p"));
  await expect(ownerLabel).toBeVisible();
  await expect(memberLabel).toBeVisible();
  await expect(ownerLabel.locator("xpath=../..").getByText("Owner", { exact: true })).toBeVisible();
  const memberDetails = memberLabel.locator("xpath=../..");
  await expect(memberDetails.getByText("Member", { exact: true })).toBeVisible();
  await expect(memberDetails.getByText("You", { exact: true })).toBeVisible();
  await expect(alert).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Add Member", exact: true })).toHaveCount(0);
  await expect(page).toHaveURL(settingsUrl);
});

test("an owner undoes member removal and a later confirmation removes the member once", async ({ page }) => {
  const owner = await createCompletionFixture();
  const member = await createUser("undo-removal");
  await withFixtureClient((client) => client.query(
    "INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')",
    [owner.householdId, member.id]));

  const readState = () => withFixtureClient(async (client) => ({
    roster: (await client.query(`SELECT id, user_id, role, joined_at FROM household_members WHERE household_id = $1 ORDER BY user_id`,
      [owner.householdId])).rows,
    removals: (await client.query(`SELECT user_id, entity_id, details FROM audit_logs
      WHERE household_id = $1 AND entity_type = 'user' AND action = 'DELETE'`, [owner.householdId])).rows,
  }));
  const before = await readState();
  expect(before.roster).toHaveLength(2);
  expect(before.roster).toEqual(expect.arrayContaining([
    expect.objectContaining({ user_id: owner.userId, role: "owner" }),
    expect.objectContaining({ user_id: member.id, role: "member" }),
  ]));
  expect(before.removals).toEqual([]);

  await page.clock.install();
  await signInAs(page, owner);
  await page.goto("/settings/members");
  const trigger = page.getByRole("button", { name: `Remove ${member.name} from household`, exact: true });
  const dialog = page.getByRole("alertdialog", { name: "Remove Member", exact: true });
  const undo = page.getByRole("button", { name: "Undo", exact: true });
  const confirmRemoval = async () => {
    await trigger.click();
    await expect(dialog).toContainText(member.name);
    await dialog.getByRole("button", { name: "Remove Member", exact: true }).click();
  };
  const membersPath = "/api/household/members";
  const removal: SubmitStep = { name: "household-member-removal", method: "DELETE", path: `${membersPath}/${member.id}` };
  const deletes: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() === "DELETE" && path.startsWith(`${membersPath}/`)) deletes.push(path);
  });

  await expect(trigger).toBeEnabled();
  const undoWindowMs = 5_000;
  // Pause after the signed roster loads. Advance the browser's timers while using the real controls.
  await page.clock.pauseAt(await page.evaluate(() => Date.now()) + 10_000);
  await confirmRemoval();
  await page.clock.runFor(50);
  await undo.click();
  await page.clock.runFor(50);
  await expect(page.getByText("Removal cancelled", { exact: true })).toBeVisible();
  await page.clock.runFor(undoWindowMs);
  await expect(trigger).toBeEnabled();
  await expect(undo).toHaveCount(0);
  expect(await readState()).toEqual(before);
  expect(deletes).toEqual([]);

  const expiresAt = (await page.evaluate(() => Date.now())) + undoWindowMs;
  const removed = await submitStep(page, removal, async () => {
    await confirmRemoval();
    await page.clock.runFor(undoWindowMs - 1);
    await expect(undo).toBeVisible();
    expect(deletes).toEqual([]);
    await page.clock.runFor(1);
  });
  // The real DELETE must answer while browser time is still at the five-second deadline.
  expect(await page.evaluate(() => Date.now())).toBe(expiresAt);
  await page.clock.resume();
  const ownerContext = { "x-capital-subject": owner.userId, "x-capital-household": owner.householdId };
  expect(removed.request().headers()).toMatchObject(ownerContext);
  expect(removed.request().postData()).toBeNull();
  expect(removed.status()).toBe(200);
  expect(await removed.json()).toEqual({ success: true, data: null });
  await expect(undo).toHaveCount(0);
  expect(await readState()).toEqual({
    roster: before.roster.filter((row) => row.user_id === owner.userId),
    removals: [{ user_id: owner.userId, entity_id: member.id, details: { oldValue: { role: "member" }, action: "member_removed" } }],
  });

  await page.reload();
  await expect(page.getByRole("button", { name: "Add Member", exact: true })).toBeVisible();
  await expect(page.getByText(member.name, { exact: true })).toHaveCount(0);
  const roster = await page.request.get(membersPath, { headers: ownerContext });
  expect(roster.status()).toBe(200);
  expect((await roster.json()).data.members).toEqual([expect.objectContaining({ userId: owner.userId, role: "owner" })]);
  expect(deletes).toEqual([removal.path]);
});

testWithMutants("an owner changes a member to View Only and reads back that member's role", { corrupt: [MEMBER_ROLE] }, async (page) => {
  const owner = await createCompletionFixture();
  const member = await createUser("role-change");
  await withFixtureClient((client) => client.query(
    "INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')",
    [owner.householdId, member.id]));

  await signInAs(page, owner);
  const origin = new URL(page.url()).origin;
  const ownerContext = { "x-capital-subject": owner.userId, "x-capital-household": owner.householdId };
  const membersPath = "/api/household/members";
  const rolePath = `${membersPath}/${member.id}/role`;
  const roleWrites: string[] = [];
  page.on("request", (request) => {
    const { pathname } = new URL(request.url());
    if (request.method() === "PUT" && pathname.startsWith(`${membersPath}/`) && pathname.endsWith("/role")) {
      roleWrites.push(pathname);
    }
  });
  await page.goto("/settings/members");
  const roleSelect = page.getByRole("combobox", { name: `Change role for ${member.name}`, exact: true });
  await expect(roleSelect).toBeEnabled();
  await expect(roleSelect).toHaveText("Member");
  await roleSelect.click();

  const changed = await submitStep(page, MEMBER_ROLE,
    () => page.getByRole("option", { name: "View Only", exact: true }).click());
  expect(changed.status()).toBe(200);
  expect(changed.url()).toBe(`${origin}${rolePath}`);
  expect(changed.request().headers()).toMatchObject(ownerContext);

  // The server accepts both read-only roles. Observe the stored value before asserting the submitted role.
  let roster: HouseholdMemberDto[] = [];
  await readBack(MEMBER_ROLE, "view_only", {
    api: async () => {
      const response = await page.request.get(`${origin}${membersPath}`, {
        headers: { ...ownerContext, "Cache-Control": "no-cache" },
      });
      expect(response.status()).toBe(200);
      const body = await response.json() as { success: boolean; data: { members: HouseholdMemberDto[] } };
      expect(body.success).toBe(true);
      roster = body.data.members;
      return responseValue(roster.find(({ userId }) => userId === member.id)?.role, "target member role");
    },
    db: () => storedValue("SELECT role AS value FROM household_members WHERE household_id = $1 AND user_id = $2",
      [owner.householdId, member.id]),
  });

  expect(changed.request().postDataJSON()).toEqual({ role: "view_only" });
  expect(await changed.json()).toMatchObject({
    success: true, data: { member: { userId: member.id, householdId: owner.householdId, role: "view_only" } },
  });
  expect(roster.map(({ userId, role }) => ({ userId, role }))).toEqual(expect.arrayContaining([
    { userId: owner.userId, role: "owner" }, { userId: member.id, role: "view_only" },
  ]));
  expect(roster).toHaveLength(2);
  expect(await membership(owner.userId)).toEqual([{ household_id: owner.householdId, role: "owner" }]);
  const audits = await withFixtureClient(async (client) => (await client.query(
    `SELECT user_id, entity_id, details FROM audit_logs
     WHERE household_id = $1 AND entity_type = 'user' AND entity_id = $2 AND action = 'UPDATE'`,
    [owner.householdId, member.id])).rows);
  expect(audits).toEqual([{
    user_id: owner.userId, entity_id: member.id,
    details: {
      action: "role_change", oldValue: { role: "member" }, newValue: { role: "view_only" },
      changes: { role: { from: "member", to: "view_only" } },
    },
  }]);

  await page.reload();
  await expect(roleSelect).toHaveText("View Only");
  expect(roleWrites).toEqual([rolePath]);
});
