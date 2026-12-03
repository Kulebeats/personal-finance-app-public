import { randomUUID } from "node:crypto";
import { basename } from "node:path";
import bcrypt from "bcryptjs";
import type { APIRequestContext } from "@playwright/test";
import { test as protectedTest, expect, type Page } from "./protected-test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { extractInvitationLink } from "../server/testing/invite-mail-link";
import type { CapturedMail } from "../server/testing/smtp-sink";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { productionBrowserReporter } from "./utils/production-mfa-artifacts";
import { contextFrom, expectProductionProfile, IS_PRODUCTION_RUNTIME } from "./utils/production-profile";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const INVITE: SubmitStep = {
  name: "invite-role", method: "POST", path: "/api/household/invite", corruptField: "role",
  corruptWith: (role) => role === "member" ? "view_only" : undefined,
};
const LOGIN = "/api/auth/login";
const ACCEPT = "/api/household/invite/accept";
const origin = loadTestTarget().server!.origin;
const DEBUG_ENV = [
  "DEBUG", "NODE_DEBUG", "PWDEBUG", "PWPAUSE", "PWTEST_WATCH", "PW_RUNNER_DEBUG",
  "PW_TEST_DEBUG_REPORTERS", "PW_TEST_CONNECT_WS_ENDPOINT", "PW_TEST_REUSE_CONTEXT",
];

const test = protectedTest.extend<{}, { inviteArtifactPolicy: void }>({
  inviteArtifactPolicy: [async ({}, use, workerInfo) => {
    const { configFile, reporter } = workerInfo.config;
    const mode = process.env.PFA_E2E_MUTATION;
    const inMutationRunner = mode === "each-step" && process.env.PW_REPORTER === "json" &&
      Boolean(process.env.PLAYWRIGHT_JSON_OUTPUT_NAME);
    const expectedReporter = inMutationRunner ? "json" : "line";
    if (IS_PRODUCTION_RUNTIME || !configFile || basename(configFile) !== "playwright.production.config.ts" ||
        (mode && !inMutationRunner) || process.env.PW_TEST_REPORTER || DEBUG_ENV.some(name => process.env[name]) ||
        productionBrowserReporter() !== expectedReporter || process.env.PFA_MFA_UNSAFE_BROWSER_OPTIONS ||
        reporter.length !== 1 || reporter[0][0] !== expectedReporter) {
      throw new Error("Invitation witness requires the admitted non-interactive production browser profile");
    }
    process.env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
    await use();
  }, { scope: "worker", auto: true }],
});

test.use({ trace: "off", screenshot: "off", video: "off" });
test.skip(IS_PRODUCTION_RUNTIME, "This invitation witness is scoped to the standard built production-mode profile");

/** Never attach raw URL, DOM, SQL or credential-bearing causes to the test error. */
async function privateStage<T>(name: string, operation: () => Promise<T>): Promise<T> {
  try { return await operation(); }
  catch { throw new Error(`R03 invitation witness failed: ${name}`); }
}

async function createInvitee() {
  return withFixtureClient(async (client, runId) => {
    const username = `r03-invitee-${runId}-${randomUUID().slice(0, 8)}`;
    const email = `${username}@example.invalid`;
    const password = `Synthetic!9-${randomUUID()}`;
    const hash = await bcrypt.hash(password, 12);
    const { rows: [user] } = await client.query<{ id: string }>(
      `INSERT INTO users (username, email, password_hash, full_name, email_verified)
       VALUES ($1, $2, $3, 'Synthetic R03 Invitee', true) RETURNING id`,
      [username, email, hash],
    );
    return { id: user.id, email, password };
  });
}

async function recipientMail(request: APIRequestContext, email: string): Promise<CapturedMail[]> {
  return privateStage("read the local mailbox", async () => {
    const response = await request.get("/__test/mail");
    if (response.status() !== 200) throw new Error("Mailbox unavailable");
    const { messages } = await response.json() as { messages: CapturedMail[] };
    return messages.filter((mail) => mail.to.includes(email));
  });
}

interface InvitationState {
  role: string;
  accepted: boolean;
  accepted_by: string | null;
  member_role: string | null;
}

async function invitationState(id: string, householdId: string, userId: string, email: string) {
  return withFixtureClient(async (client) => (await client.query<InvitationState>(
    `SELECT i.role, i.accepted_at IS NOT NULL AS accepted, i.accepted_by, m.role AS member_role
     FROM household_invitations i
     LEFT JOIN household_members m ON m.household_id = i.household_id AND m.user_id = $3
     WHERE i.id = $1 AND i.household_id = $2 AND i.email = $4`,
    [id, householdId, userId, email],
  )).rows);
}

function observedRole(role: unknown): string {
  if (role !== "member" && role !== "view_only") throw new Error("Unexpected invitation role");
  return role;
}

function waitForPost(page: Page, pathname: string) {
  return page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === pathname);
}

testWithMutants("the SMTP-delivered invitation joins its intended recipient from a fresh browser", { corrupt: [INVITE] }, async (_page, request, browser) => {
  await privateStage("confirm the built production-mode profile", () => expectProductionProfile(request));
  const owner = await privateStage("create the disposable owner", createCompletionFixture);
  const invitee = await privateStage("create the disposable invitee", createInvitee);
  expect((await recipientMail(request, invitee.email)).length, "the invitee starts without captured mail").toBe(0);

  const inviting = await privateStage("open the owner browser context", () => contextFrom(browser, 97));
  let invitationId: string;
  try {
    const outcome = await privateStage("submit the signed invitation", async () => {
      const page = await inviting.newPage();
      await signInAs(page, owner);
      await page.goto("/settings/members");
      await page.getByRole("button", { name: "Add Member", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Invite a household member" });
      await dialog.getByLabel("Email address", { exact: true }).fill(invitee.email);
      const response = await submitStep(page, INVITE,
        () => dialog.getByRole("button", { name: "Send invitation", exact: true }).click());
      if (response.status() !== 201) throw new Error("Invitation was refused");
      const { data } = await response.json() as { data: { invitation: { id: string; role: string } } };
      if (!/^[0-9a-f-]{36}$/.test(data.invitation.id)) throw new Error("Invalid invitation identity");
      return { id: data.invitation.id, role: observedRole(data.invitation.role) };
    });
    invitationId = outcome.id;
    // The role is safe to report and lets a mutant earn its failure before any link is read.
    await readBack(INVITE, "member", {
      api: async () => outcome.role,
      db: () => privateStage("read the persisted invitation role", async () => {
        const [row] = await invitationState(invitationId, owner.householdId, invitee.id, invitee.email);
        return observedRole(row?.role);
      }),
    });
  } finally {
    await privateStage("close the owner browser context", () => inviting.close());
  }

  const readState = () => privateStage("read the scoped invitation and membership",
    () => invitationState(invitationId, owner.householdId, invitee.id, invitee.email));
  expect(await readState()).toEqual([{ role: "member", accepted: false, accepted_by: null, member_role: null }]);

  let messages: CapturedMail[] = [];
  await expect.poll(async () => (messages = await recipientMail(request, invitee.email)).length, {
    message: "exactly one message must reach the disposable invitee",
  }).toBe(1);
  const link = await privateStage("extract the delivered invitation button", async () => {
    const [mail] = messages;
    if (mail.to.length !== 1 || !mail.to.includes(invitee.email)) throw new Error("Unexpected envelope recipient");
    return extractInvitationLink(mail.raw, origin);
  });

  const accepting = await privateStage("open a fresh invitee browser context", () => contextFrom(browser, 98));
  try {
    await privateStage("sign in from the delivered invitation and accept it", async () => {
      const page = await accepting.newPage();
      await page.goto(link.href);
      await page.getByRole("link", { name: "Sign in", exact: true }).click();
      await page.getByLabel(/email/i).fill(invitee.email);
      await page.getByPlaceholder(/enter your password/i).fill(invitee.password);
      const [login] = await Promise.all([waitForPost(page, LOGIN), page.getByRole("button", { name: /sign in/i }).click()]);
      if (login.status() !== 200) throw new Error("Invitee sign-in was refused");
      await page.waitForURL(url => url.href === link.href);
      await expect(page.getByText(invitee.email, { exact: true })).toBeVisible();
      const [accepted] = await Promise.all([waitForPost(page, ACCEPT),
        page.getByRole("button", { name: "Accept invitation", exact: true }).click()]);
      if (accepted.status() !== 200) throw new Error("Invitation acceptance was refused");
      await expect(page).toHaveURL("/");
    });
  } finally {
    await privateStage("close the invitee browser context", () => accepting.close());
  }

  expect(await readState()).toEqual([{ role: "member", accepted: true, accepted_by: invitee.id, member_role: "member" }]);
}, test);
