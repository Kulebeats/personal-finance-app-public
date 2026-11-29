import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";

/**
 * AH-05: the membership journeys through the real UI, each read back from the
 * database.
 *
 * 1. An owner invites someone; the invitee opens /invite/:code signed out,
 *    signs in through the page's own link, comes back and accepts; then leaves
 *    the household from Settings > Members.
 * 2. An owner hands the household to a member; the roles swap (the old owner
 *    becomes an admin).
 *
 * The invite code only leaves the server by e-mail and this profile has no
 * mail sink, so the spec reads the stored code of the invitation the UI just
 * created. That proves the accept page and endpoint, not delivery (AH-03).
 *
 * QA-01 / R20.2: the invite is mutation-checked (scripts/e2e-mutation-check.mjs).
 * Its mutant invites a different, still valid address, which the read-back of
 * the stored invitation must see. The accept and the ownership transfer carry
 * only a code or a member's id, which the server refuses when changed.
 */
const INVITE: SubmitStep = {
  name: "invite", method: "POST", path: "/api/household/invite", corruptField: "email",
  corruptWith: (email) => (typeof email === "string" ? `mutant-${email}` : undefined),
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
