import { randomUUID } from "node:crypto";
import bcrypt from "bcryptjs";
import type { Request } from "@playwright/test";
import type { HouseholdMemberDto, InvitableRole } from "@shared/household-members";
import type { SessionStatus } from "@shared/session-status";
import { expect, test, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

// The acceptance URL contains a disposable invitation code.
test.use({ trace: "off", screenshot: "off", video: "off" });

const INVITE = "/api/household/invite";
const INVITATIONS = "/api/household/invitations";
const ACCEPT = "/api/household/invite/accept";
const MEMBERS = "/api/household/members";
const OWNER_NAME = "Synthetic Golden A";
const adminInviteChoices = ["View Only", "Professional", "Member"] as const;

const journeys = [
  { title: "an owner invites an Admin and the intended recipient joins", step: "invite-admin-role",
    role: "admin", label: "Admin", badge: "Admin" },
  { title: "an owner invites a View Only member and the intended recipient joins", step: "invite-view-only-role",
    role: "view_only", label: "View Only", badge: "View Only" },
  { title: "an owner invites a Professional and the intended recipient joins", step: "invite-professional-role",
    role: "professional", label: "Professional", badge: "Professional (read-only)" },
] as const satisfies readonly {
  title: string; step: string; role: InvitableRole; label: string; badge: string;
}[];

interface Invitee { userId: string; email: string; password: string; name: string }
interface Invitation { id: string; email: string; role: InvitableRole; invitedBy: string }

async function createInvitee(label: string): Promise<Invitee> {
  return withFixtureClient(async (client, runId) => {
    const suffix = randomUUID().slice(0, 8);
    const username = `j02-invitee-${runId}-${suffix}`;
    const email = `${username}@example.invalid`;
    const password = `Synthetic!9-${randomUUID()}`;
    const name = `Synthetic ${label} ${suffix}`;
    const { rows: [user] } = await client.query<{ id: string }>(`INSERT INTO users
      (username, email, password_hash, full_name, display_name, timezone, email_verified)
      VALUES ($1, $2, $3, $4, $4, 'Africa/Lusaka', true) RETURNING id`,
    [username, email, await bcrypt.hash(password, 12), name]);
    return { userId: user.id, email, password, name };
  });
}

async function deleteFixtures(owner: CompletionFixture, invitee?: Invitee) {
  const userIds = invitee ? [owner.userId, invitee.userId] : [owner.userId];
  await withFixtureClient(async client => {
    await client.query("BEGIN");
    try {
      // Close both browsers first, then take the session store's user lock before deleting sessions.
      await client.query("SELECT id FROM users WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [userIds]);
      await client.query(`DELETE FROM "session" WHERE sess->>'userId' = ANY($1::text[])`, [userIds]);
      await client.query("DELETE FROM security_audit_logs WHERE user_id = ANY($1::uuid[]) OR target_user_id = ANY($1::uuid[])",
        [userIds]);
      await client.query("DELETE FROM households WHERE id = $1", [owner.householdId]);
      await client.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [userIds]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
}

function householdHeaders(userId: string, householdId: string) {
  return { "x-capital-subject": userId, "x-capital-household": householdId };
}

async function signedGet<T>(page: Page, path: string, headers?: Record<string, string>): Promise<T> {
  const response = await page.request.get(path, { headers: { ...headers, "cache-control": "no-cache" }, maxRedirects: 0 });
  expect(response.status()).toBe(200);
  const body = await response.json() as { success: boolean; data: T };
  expect(body.success).toBe(true);
  return body.data;
}

// Keep credential and invitation URL failures out of reporter errors.
async function privateStep<T>(label: string, run: () => Promise<T>): Promise<T> {
  try { return await run(); }
  catch { throw new Error(`J02: ${label} failed`); }
}

async function acceptInBrowser(page: Page, invitee: Invitee, owner: CompletionFixture, invitationId: string,
  role: InvitableRole) {
  const initial = await signedGet<SessionStatus>(page, "/api/auth/session");
  expect(initial.state).toBe("anonymous");

  const path = await privateStep("locate the disposable invitation", async () => {
    const code = await storedValue(`SELECT invite_code AS value FROM household_invitations
      WHERE id = $1 AND household_id = $2 AND email = $3 AND accepted_at IS NULL`,
    [invitationId, owner.householdId, invitee.email]);
    return `/invite/${encodeURIComponent(code)}`;
  });
  await privateStep("sign in from the invitation and return to it", async () => {
    await page.goto(path);
    await page.getByRole("link", { name: "Sign in", exact: true }).click();
    await page.getByLabel(/email/i).fill(invitee.email);
    await page.getByPlaceholder(/enter your password/i).fill(invitee.password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await page.waitForURL(url => url.pathname === path);
    await expect(page.getByText(invitee.email, { exact: true })).toBeVisible();
  });

  const before = await signedGet<SessionStatus>(page, "/api/auth/session");
  expect(before.state).toBe("verified_without_household");
  expect("subject" in before && before.subject.id === invitee.userId && before.subject.email === invitee.email,
    "the verified invitee owns the accepting session").toBe(true);

  // This public route signs the write with the invitee's session cookie.
  const accepted = await privateStep("accept the invitation in the intended session", async () => {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.request().method() === "POST" && new URL(response.url()).pathname === ACCEPT),
      page.getByRole("button", { name: "Accept invitation", exact: true }).click(),
    ]);
    return response;
  });
  expect(accepted.status()).toBe(200);
  const body = await accepted.json() as { success: boolean; data: { accepted: boolean; role: string; household: { id: string } } };
  expect(body.success).toBe(true);
  expect(body.data.accepted).toBe(true);
  expect(body.data.role).toBe(role);
  expect(body.data.household.id).toBe(owner.householdId);
  await privateStep("land in the joined household", () => expect(page).toHaveURL("/"));

  const after = await signedGet<SessionStatus>(page, "/api/auth/session");
  expect(after.state).toBe("ready");
  expect(after.state === "ready" && after.subject.id === invitee.userId,
    "acceptance retains the invitee's subject").toBe(true);
  if (after.state !== "ready") throw new Error("The invitee session did not join a household");
  expect(after.household).toEqual({ id: owner.householdId, role });
}

async function expectRoster(page: Page, owner: CompletionFixture, invitee: Invitee,
  journey: (typeof journeys)[number], asOwner: boolean) {
  const canManage = asOwner || journey.role === "admin";
  const subject = asOwner ? owner.userId : invitee.userId;
  const { members } = await signedGet<{ members: HouseholdMemberDto[] }>(page, MEMBERS,
    householdHeaders(subject, owner.householdId));
  expect(members).toHaveLength(2);
  const entries = members.map(({ userId, name, role, email }) => ({ userId, name, role, email }));
  expect(entries).toEqual(expect.arrayContaining([
    { userId: owner.userId, name: OWNER_NAME, role: "owner", email: canManage ? owner.email : undefined },
    { userId: invitee.userId, name: invitee.name, role: journey.role, email: canManage ? invitee.email : undefined },
  ]));

  await page.goto("/settings/members");
  const name = page.getByText(invitee.name, { exact: true }).and(page.locator("p"));
  const details = name.locator("xpath=../..");
  await expect(details.getByText(journey.badge, { exact: true })).toBeVisible();
  const selfName = asOwner ? OWNER_NAME : invitee.name;
  const self = page.getByText(selfName, { exact: true }).and(page.locator("p")).locator("xpath=../..");
  await expect(self.getByText("You", { exact: true })).toBeVisible();
  const add = page.getByRole("button", { name: "Add Member", exact: true });
  if (canManage) await expect(add).toBeVisible();
  else await expect(add).toHaveCount(0);
}

async function expectInviteChoices(page: Page, labels: readonly string[]) {
  const listbox = page.getByRole("listbox");
  await expect(listbox).toBeVisible();
  await expect(listbox.getByRole("option")).toHaveCount(labels.length);
  for (const label of labels) {
    const option = listbox.getByRole("option", { name: new RegExp(`^${label} - `) });
    await expect(option).toBeVisible();
    await expect(option).toBeEnabled();
  }
  return listbox;
}

async function expectAdminInviteChoices(page: Page) {
  let invitePosts = 0;
  const observeInvite = (request: Request) => {
    if (request.method() === "POST" && new URL(request.url()).pathname === INVITE) invitePosts += 1;
  };
  page.on("request", observeInvite);
  try {
    await page.getByRole("button", { name: "Add Member", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Invite a household member", exact: true });
    const role = dialog.getByRole("combobox", { name: "Select role for new member", exact: true });
    for (const label of adminInviteChoices) {
      const name = new RegExp(`^${label} - `);
      await role.click();
      const listbox = await expectInviteChoices(page, adminInviteChoices);
      await listbox.getByRole("option", { name }).click();
      await expect(role).toHaveText(name);
    }

    await expect(dialog.getByLabel("Email address", { exact: true })).toHaveValue("");
    await expect(dialog.getByRole("button", { name: "Send invitation", exact: true })).toBeDisabled();
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();
    expect(invitePosts).toBe(0);
  } finally {
    page.off("request", observeInvite);
  }
}

for (const journey of journeys) {
  const step: SubmitStep = {
    name: journey.step, method: "POST", path: INVITE, corruptField: "role",
    corruptWith: role => role === journey.role ? "member" : undefined,
  };

  testWithMutants(journey.title, { corrupt: [step] }, async (_page, _request, browser) => {
    const { baseURL, timezoneId } = test.info().project.use;
    if (!baseURL) throw new Error("The protected completion browser origin is required");
    const owner = await privateStep("seed the disposable owner", createCompletionFixture);
    let invitee: Invitee | undefined;
    try {
      const recipient = await privateStep("seed a verified disposable invitee", () => createInvitee(journey.label));
      invitee = recipient;
      const ownerContext = await browser.newContext({ baseURL, timezoneId });
      try {
        const ownerPage = await ownerContext.newPage();
        await privateStep("sign in as the owner", () => signInAs(ownerPage, owner));
        await ownerPage.goto("/settings/members");
        await ownerPage.getByRole("button", { name: "Add Member", exact: true }).click();
        const dialog = ownerPage.getByRole("dialog", { name: "Invite a household member" });
        await dialog.getByLabel("Email address", { exact: true }).fill(recipient.email);
        await dialog.getByRole("combobox", { name: "Select role for new member", exact: true }).click();
        if (journey.role === "admin") await expectInviteChoices(ownerPage, ["Admin", ...adminInviteChoices]);
        await ownerPage.getByRole("option", { name: new RegExp(`^${journey.label} - `) }).click();

        const invited = await submitStep(ownerPage, step,
          () => dialog.getByRole("button", { name: "Send invitation", exact: true }).click());
        expect(invited.status()).toBe(201);
        const headers = householdHeaders(owner.userId, owner.householdId);
        expect(invited.request().headers()).toMatchObject(headers);
        const body = await invited.json() as { success: boolean; data: { invitation: Pick<Invitation, "id" | "email"> } };
        expect(body.success).toBe(true);
        expect(body.data.invitation.email).toBe(recipient.email);
        const invitationId = body.data.invitation.id;

        // A different valid role still returns 201. Let both exact reads observe it before role UI or acceptance.
        await readBack(step, journey.role, {
          api: async () => {
            const { invitations } = await signedGet<{ invitations: Invitation[] }>(ownerPage, INVITATIONS, headers);
            const pending = invitations.filter(row => row.email === recipient.email);
            expect(pending).toHaveLength(1);
            expect(pending[0]).toMatchObject({ id: invitationId, invitedBy: owner.userId });
            return responseValue(pending[0].role, "pending invitation role");
          },
          db: () => storedValue(`SELECT role AS value FROM household_invitations
            WHERE id = $1 AND household_id = $2 AND email = $3 AND invited_by = $4 AND accepted_at IS NULL`,
          [invitationId, owner.householdId, recipient.email, owner.userId]),
        });
        expect(invited.request().postDataJSON()).toEqual({ email: recipient.email, role: journey.role });
        const pending = ownerPage.getByRole("list", { name: "Pending invitations" }).getByRole("listitem")
          .filter({ has: ownerPage.getByText(recipient.email, { exact: true }) });
        await expect(pending.getByText(journey.label, { exact: true })).toBeVisible();

        const inviteeContext = await browser.newContext({ baseURL, timezoneId });
        try {
          const inviteePage = await inviteeContext.newPage();
          await acceptInBrowser(inviteePage, recipient, owner, invitationId, journey.role);
          await expectRoster(inviteePage, owner, recipient, journey, false);
          if (journey.role === "admin") await expectAdminInviteChoices(inviteePage);
        } finally {
          await inviteeContext.close();
        }
        await expectRoster(ownerPage, owner, recipient, journey, true);
        await expect(ownerPage.getByRole("region", { name: "Pending invitations" })
          .getByText("No invitations are waiting.", { exact: true })).toBeVisible();

        const { rows } = await withFixtureClient(client => client.query(`SELECT i.role, i.accepted_by,
            i.accepted_at IS NOT NULL AS accepted, m.role AS member_role
          FROM household_invitations i
          JOIN household_members m ON m.household_id = i.household_id AND m.user_id = $4
          WHERE i.id = $1 AND i.household_id = $2 AND i.email = $3`,
        [invitationId, owner.householdId, recipient.email, recipient.userId]));
        expect(rows).toEqual([{ role: journey.role, accepted_by: recipient.userId, accepted: true, member_role: journey.role }]);
      } finally {
        await ownerContext.close();
      }
    } finally {
      await deleteFixtures(owner, invitee);
    }
  });
}
