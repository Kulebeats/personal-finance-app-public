/**
 * AH-11 on the production-mode profile: two-step verification end to end.
 *
 * Every code comes from the mail the app really sent (its SMTP path to the
 * profile's loopback sink), never from the database. CSRF, step-up and the
 * limiters are live. Each sign-in uses its own browser context and address, so
 * the per-IP credential budget of one step never limits another.
 *
 * A provider outage is the sink refusing every recipient (`setMailOutage`):
 * the app's send fails exactly as it does when a real provider is down.
 *
 * The MFA settings router answers at most 5 requests a minute per client
 * address (`strictLimiter`), and the status read and the step-up count too.
 * One enrolment is six of them (status, enable answered 401, step-up, enable,
 * confirm, the status refresh), so the specs move a context to a new address
 * between steps (`moveTo`) instead of spending one bucket past its limit.
 */
import type { Browser, BrowserContext, Page, Response } from "@playwright/test";
import { test, expect } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { contextFrom, expectProductionProfile } from "./utils/production-profile";
import { mailedCodes, nextCode, setMailOutage } from "./utils/mailbox";

const MFA = "/api/settings/security/mfa";
const BACKUP_CODE_COUNT = 8;

interface MfaRow {
  mfa_enabled: boolean; mfa_method: string | null; backup_codes: number; backup_issued: boolean;
  enabled_audits: number; disabled_audits: number;
}

async function mfaRow(userId: string): Promise<MfaRow> {
  const { rows } = await withFixtureClient((client) => client.query<MfaRow>(`
    SELECT mfa_enabled, mfa_method, COALESCE(jsonb_array_length(mfa_backup_codes), 0)::int AS backup_codes,
      mfa_backup_codes_generated_at IS NOT NULL AS backup_issued,
      (SELECT count(*)::int FROM security_audit_logs WHERE user_id = $1 AND event_type = 'MFA_ENABLED') AS enabled_audits,
      (SELECT count(*)::int FROM security_audit_logs WHERE user_id = $1 AND event_type = 'MFA_DISABLED') AS disabled_audits
    FROM users WHERE id = $1`, [userId]));
  expect(rows).toHaveLength(1);
  return rows[0];
}

const OFF: MfaRow = { mfa_enabled: false, mfa_method: null, backup_codes: 0, backup_issued: false, enabled_audits: 0, disabled_audits: 0 };

const isCall = (path: string) => (response: Response) =>
  new URL(response.url()).pathname === path && response.request().method() === "POST";

/** Clicks and returns the request's final answer (a step-up 401 is retried by the client, so it is skipped). */
async function finalAnswer(page: Page, path: string, click: () => Promise<void>): Promise<Response> {
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => isCall(path)(candidate) && candidate.status() !== 401), click(),
  ]);
  return response;
}

async function fillPasswordAndSignIn(page: Page, fixture: CompletionFixture): Promise<Response> {
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  const [response] = await Promise.all([page.waitForResponse(isCall("/api/auth/login")),
    page.getByRole("button", { name: /sign in/i }).click()]);
  expect(response.status()).toBe(200);
  return response;
}

async function signInPage(browser: Browser, octet: number, fixture: CompletionFixture): Promise<{ context: BrowserContext; page: Page }> {
  const context = await contextFrom(browser, octet);
  const page = await context.newPage();
  await fillPasswordAndSignIn(page, fixture);
  return { context, page };
}

/** On the MFA step of sign-in: enter a code (or a backup code) and return the verify answer. */
async function verifySignIn(page: Page, code: string, isBackup: boolean): Promise<Response> {
  if (isBackup) await page.getByRole("button", { name: "Use a backup code", exact: true }).click();
  await page.getByLabel(isBackup ? "Backup Code" : "Verification Code").fill(code);
  const [response] = await Promise.all([page.waitForResponse(isCall("/api/auth/mfa/verify")),
    page.getByRole("button", { name: "Verify Code", exact: true }).click()]);
  return response;
}

/** Gives the context a fresh client address, so a later step starts a new strictLimiter bucket. */
async function moveTo(context: BrowserContext, lastOctet: number): Promise<void> {
  await context.setExtraHTTPHeaders({ "X-Forwarded-For": `203.0.113.${lastOctet}` });
}

const toast = (page: Page, copy: string) => page.locator("[data-sonner-toast]").filter({ hasText: copy }).first();

const enrolmentDialog = (page: Page) => page.getByRole("dialog", { name: "Turn on two-step verification", exact: true });

async function openEnrolment(page: Page): Promise<void> {
  await page.goto("/settings/security");
  await page.getByRole("button", { name: "Turn on two-step verification", exact: true }).click();
  await expect(enrolmentDialog(page)).toBeVisible();
}

/** Asks the open enrolment dialog for a code; the first ask in a session needs the password step-up. */
async function askForEnrolmentCode(page: Page, fixture: CompletionFixture, withStepUp: boolean): Promise<Response> {
  const enrolment = enrolmentDialog(page);
  return finalAnswer(page, `${MFA}/enable`, async () => {
    await enrolment.getByRole("button", { name: "Send code", exact: true }).click();
    if (!withStepUp) return;
    const stepUp = page.getByRole("dialog", { name: "Confirm it's you", exact: true });
    await stepUp.getByLabel("Password", { exact: true }).fill(fixture.password);
    await stepUp.getByRole("button", { name: "Confirm", exact: true }).click();
  });
}

/** Enters the mailed enrolment code and saves the backup codes; returns them as shown. */
async function confirmEnrolment(page: Page, code: string): Promise<string[]> {
  const enrolment = enrolmentDialog(page);
  await enrolment.getByLabel("6-digit code from your email", { exact: true }).fill(code);
  const confirmed = await finalAnswer(page, `${MFA}/enable/confirm`,
    () => enrolment.getByRole("button", { name: "Turn on", exact: true }).click());
  expect(confirmed.status()).toBe(200);
  const backup = page.getByRole("dialog", { name: "Save your backup codes", exact: true });
  await expect(backup.getByRole("listitem")).toHaveCount(BACKUP_CODE_COUNT);
  const codes = (await backup.getByRole("listitem").allTextContents()).map((text) => text.trim());
  await backup.getByRole("checkbox", { name: "I've saved these codes somewhere safe", exact: true }).check();
  await backup.getByRole("button", { name: "Done", exact: true }).click();
  await expect(backup).toBeHidden();
  return codes;
}

test.beforeEach(async ({ request }) => {
  await expectProductionProfile(request);
});

test("enrol with a mailed code, sign in with a backup code once, then turn it off", async ({ browser, request }) => {
  const fixture = await createCompletionFixture();
  expect(await mfaRow(fixture.userId)).toEqual(OFF);

  // Enrol. Nothing changes until the mailed code comes back.
  const enrolling = await signInPage(browser, 90, fixture);
  await openEnrolment(enrolling.page);
  expect((await askForEnrolmentCode(enrolling.page, fixture, true)).status()).toBe(200);
  expect(await mfaRow(fixture.userId)).toEqual(OFF);
  await moveTo(enrolling.context, 95); // .90 has spent 4: status, enable 401, step-up, enable.
  const backupCodes = await confirmEnrolment(enrolling.page, await nextCode(request, fixture.email, "settings", 0));
  expect(backupCodes).toHaveLength(BACKUP_CODE_COUNT);
  expect(new Set(backupCodes).size).toBe(BACKUP_CODE_COUNT);
  backupCodes.forEach((code) => expect(code).toMatch(/^[0-9A-F]{8}$/));
  const on: MfaRow = { ...OFF, mfa_enabled: true, mfa_method: "email", backup_codes: BACKUP_CODE_COUNT, backup_issued: true, enabled_audits: 1 };
  expect(await mfaRow(fixture.userId)).toEqual(on);
  await expect(enrolling.page.getByText(`${BACKUP_CODE_COUNT} backup codes left`, { exact: true })).toBeVisible();
  await enrolling.context.close();

  // A new sign-in now stops at the code step; a backup code completes it once.
  const first = await signInPage(browser, 91, fixture);
  await expect(first.page.getByText("Two-Factor Authentication", { exact: true })).toBeVisible();
  expect((await verifySignIn(first.page, backupCodes[0], true)).status()).toBe(200);
  await expect(first.page).toHaveURL("/");
  expect((await first.page.request.get("/api/accounts")).status()).toBe(200);
  expect(await mfaRow(fixture.userId)).toEqual({ ...on, backup_codes: BACKUP_CODE_COUNT - 1 });
  await first.context.close();

  // The same backup code is refused; the mailed sign-in code still works.
  const second = await signInPage(browser, 92, fixture);
  const reused = await verifySignIn(second.page, backupCodes[0], true);
  expect(reused.status()).toBe(401);
  await expect(toast(second.page, "That code is wrong or has expired. Check your email and try again.")).toBeVisible();
  await expect(second.page).toHaveURL(/\/login/);
  expect((await second.page.request.get("/api/accounts")).status()).toBe(401);
  expect(await mfaRow(fixture.userId)).toEqual({ ...on, backup_codes: BACKUP_CODE_COUNT - 1 });
  // Codes so far: the enrolment code, then one per sign-in (the first went unused).
  const signInCode = await nextCode(request, fixture.email, "login", 2);
  await second.page.getByRole("button", { name: "Use verification code instead", exact: true }).click();
  expect((await verifySignIn(second.page, signInCode, false)).status()).toBe(200);
  await expect(second.page).toHaveURL("/");

  // Turn off: password, a fresh mailed code, and the step-up this new session has not done yet.
  await second.page.goto("/settings/security");
  await second.page.getByRole("button", { name: "Turn off", exact: true }).click();
  const disable = second.page.getByRole("dialog", { name: "Turn off two-step verification", exact: true });
  const sent = await finalAnswer(second.page, `${MFA}/code`, () => disable.getByRole("button", { name: "Send code", exact: true }).click());
  expect(sent.status()).toBe(200);
  await disable.getByLabel("6-digit code from your email", { exact: true }).fill(await nextCode(request, fixture.email, "settings", 3));
  await disable.getByLabel("Current password", { exact: true }).fill(fixture.password);
  await moveTo(second.context, 96); // .92 has spent 2 here: status, code.
  const turnedOff = await finalAnswer(second.page, `${MFA}/disable`, async () => {
    await disable.getByRole("button", { name: "Turn off", exact: true }).click();
    const stepUp = second.page.getByRole("dialog", { name: "Confirm it's you", exact: true });
    await stepUp.getByLabel("Password", { exact: true }).fill(fixture.password);
    await stepUp.getByRole("button", { name: "Confirm", exact: true }).click();
  });
  expect(turnedOff.status()).toBe(200);
  await expect(disable).toBeHidden();
  await expect(second.page.getByRole("button", { name: "Turn on two-step verification", exact: true })).toBeVisible();
  expect(await mfaRow(fixture.userId)).toEqual({ ...OFF, enabled_audits: 1, disabled_audits: 1 });
  await second.context.close();
});

test("a mail outage during enrolment leaves MFA off and the dialog ready to retry", async ({ browser, request }) => {
  const fixture = await createCompletionFixture();
  const { context, page } = await signInPage(browser, 93, fixture);
  await openEnrolment(page);
  await setMailOutage(request, true);
  try {
    const refused = await askForEnrolmentCode(page, fixture, true);
    expect(refused.status()).toBe(503);
    expect(await refused.json()).toMatchObject({ error: { code: "SERVICE_UNAVAILABLE" } });
    const enrolment = enrolmentDialog(page);
    await expect(enrolment.getByRole("alert")).toContainText("Please try again later.");
    await expect(enrolment.getByRole("button", { name: "Send code", exact: true })).toBeEnabled();
    await expect(enrolment.getByRole("button", { name: "Turn on", exact: true })).toBeDisabled();
    // Not half-enrolled: off, no method, no backup codes, nothing audited, nothing mailed.
    expect(await mfaRow(fixture.userId)).toEqual(OFF);
    expect(await mailedCodes(request, fixture.email)).toEqual([]);
  } finally {
    await setMailOutage(request, false);
  }

  // The provider is back: the same dialog sends a code (step-up still fresh) and enrolment completes.
  await moveTo(context, 97); // .93 has spent 4: status, enable 401, step-up, the refused enable.
  expect((await askForEnrolmentCode(page, fixture, false)).status()).toBe(200);
  await confirmEnrolment(page, await nextCode(request, fixture.email, "settings", 0));
  expect(await mfaRow(fixture.userId)).toEqual({ ...OFF, mfa_enabled: true, mfa_method: "email",
    backup_codes: BACKUP_CODE_COUNT, backup_issued: true, enabled_audits: 1 });
  await context.close();
});

test("a mail outage at sign-in says no code was sent, and a resend recovers once mail is back", async ({ browser, request }) => {
  const fixture = await createCompletionFixture();
  await withFixtureClient((client) => client.query(
    "UPDATE users SET mfa_enabled = true, mfa_method = 'email' WHERE id = $1", [fixture.userId]));
  const context = await contextFrom(browser, 94);
  const page = await context.newPage();
  await setMailOutage(request, true);
  try {
    const login = await fillPasswordAndSignIn(page, fixture);
    expect(await login.json()).toMatchObject({ data: { requiresMfa: true, codeSent: false } });
    await expect(page.getByRole("alert").filter({ hasText: "We couldn't send a code to" })).toBeVisible();
    await expect(page.getByText(/Enter the 6-digit code sent to/)).toHaveCount(0);
    // The password alone grants nothing, before any resend regenerates the session.
    expect((await page.request.get("/api/accounts")).status()).toBe(401);

    const [resend] = await Promise.all([page.waitForResponse(isCall("/api/auth/mfa/resend")),
      page.getByRole("button", { name: "Resend code", exact: true }).click()]);
    expect(resend.status()).toBe(503);
    await expect(toast(page, "We can't send email right now. Try again later.")).toBeVisible();
    await expect(page.getByRole("alert").filter({ hasText: "We couldn't send a code to" })).toBeVisible();
    expect((await page.request.get("/api/accounts")).status()).toBe(401);
    expect(await mailedCodes(request, fixture.email)).toEqual([]);
  } finally {
    await setMailOutage(request, false);
  }

  const [resent] = await Promise.all([page.waitForResponse(isCall("/api/auth/mfa/resend")),
    page.getByRole("button", { name: "Resend code", exact: true }).click()]);
  expect(resent.status()).toBe(200);
  await expect(page.getByRole("alert").filter({ hasText: "We couldn't send a code to" })).toHaveCount(0);
  expect((await verifySignIn(page, await nextCode(request, fixture.email, "login", 0), false)).status()).toBe(200);
  await expect(page).toHaveURL("/");
  expect((await page.request.get("/api/accounts")).status()).toBe(200);
  await context.close();
});
