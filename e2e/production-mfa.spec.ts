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
import { test as protectedTest, expect } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { contextFrom, expectProductionProfile } from "./utils/production-profile";
import { mailedCodes, nextCode as readNextCode, setMailOutage } from "./utils/mailbox";
import { protectProductionMfaArtifacts } from "./utils/production-mfa-artifacts";

// The added worker fixture isolates the snapshot flag from other specs. It
// finishes after test artifact teardown, including errors and test timeouts.
const test = protectedTest.extend<{}, { mfaArtifactPolicy: void }>({
  mfaArtifactPolicy: [async ({}, use, workerInfo) => {
    protectProductionMfaArtifacts(workerInfo.config.reporter);
    await use();
  }, { scope: "worker", auto: true }],
});
test.use({ screenshot: "off", trace: "off", video: "off" });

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
  await privateMfaInteraction("enter the sign-in password", () =>
    page.getByPlaceholder(/enter your password/i).fill(fixture.password));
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
  await privateMfaInteraction("enter the sign-in code", () =>
    page.getByLabel(isBackup ? "Backup Code" : "Verification Code").fill(code));
  const [response] = await Promise.all([page.waitForResponse(isCall("/api/auth/mfa/verify")),
    page.getByRole("button", { name: "Verify Code", exact: true }).click()]);
  return response;
}

/**
 * Signed in and on the mounted dashboard. The address changes before the lazy
 * dashboard chunks arrive, and a page.goto started in that window can be
 * cancelled by the app's own stale-chunk reload.
 */
async function expectDashboard(page: Page): Promise<void> {
  await expect(page).toHaveURL("/");
  await expect(page.getByRole("heading", { name: "Dashboard", level: 1 })).toBeVisible();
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
    await privateMfaInteraction("enter the enrolment step-up password", () =>
      stepUp.getByLabel("Password", { exact: true }).fill(fixture.password));
    await stepUp.getByRole("button", { name: "Confirm", exact: true }).click();
  });
}

/** Enters the mailed enrolment code and saves the backup codes; returns them as shown. */
async function confirmEnrolment(page: Page, code: string): Promise<string[]> {
  const enrolment = enrolmentDialog(page);
  await privateMfaInteraction("enter the mailed enrolment code", () =>
    enrolment.getByLabel("6-digit code from your email", { exact: true }).fill(code));
  const confirmed = await finalAnswer(page, `${MFA}/enable/confirm`,
    () => enrolment.getByRole("button", { name: "Turn on", exact: true }).click());
  expect(confirmed.status()).toBe(200);
  return privateMfaInteraction("acknowledge the original backup codes", () => acknowledgeBackupCodes(page));
}

async function acknowledgeBackupCodes(page: Page): Promise<string[]> {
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
  expect(backupCodes.length).toBe(BACKUP_CODE_COUNT);
  expect(new Set(backupCodes).size).toBe(BACKUP_CODE_COUNT);
  expect(backupCodes.every(code => /^[0-9A-F]{8}$/.test(code)), "all backup codes have the expected format").toBe(true);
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
  await expectDashboard(second.page);

  // Turn off: password, a fresh mailed code, and the step-up this new session has not done yet.
  await second.page.goto("/settings/security");
  await second.page.getByRole("button", { name: "Turn off", exact: true }).click();
  const disable = second.page.getByRole("dialog", { name: "Turn off two-step verification", exact: true });
  const sent = await finalAnswer(second.page, `${MFA}/code`, () => disable.getByRole("button", { name: "Send code", exact: true }).click());
  expect(sent.status()).toBe(200);
  const disableCode = await nextCode(request, fixture.email, "settings", 3);
  await privateMfaInteraction("enter the credentials for disabling two-step verification", async () => {
    await disable.getByLabel("6-digit code from your email", { exact: true }).fill(disableCode);
    await disable.getByLabel("Current password", { exact: true }).fill(fixture.password);
  });
  await moveTo(second.context, 96); // .92 has spent 2 here: status, code.
  const turnedOff = await finalAnswer(second.page, `${MFA}/disable`, async () => {
    await disable.getByRole("button", { name: "Turn off", exact: true }).click();
    const stepUp = second.page.getByRole("dialog", { name: "Confirm it's you", exact: true });
    await privateMfaInteraction("enter the disable step-up password", () =>
      stepUp.getByLabel("Password", { exact: true }).fill(fixture.password));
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
    const outcome = await privateMfaInteraction("read the enrolment outage response", () => refused.json()) as
      { error?: { code?: unknown } } | null;
    expect(outcome?.error?.code === "SERVICE_UNAVAILABLE", "enrolment reports the mail outage").toBe(true);
    const enrolment = enrolmentDialog(page);
    await expect(enrolment.getByRole("alert")).toContainText("Please try again later.");
    await expect(enrolment.getByRole("button", { name: "Send code", exact: true })).toBeEnabled();
    await expect(enrolment.getByRole("button", { name: "Turn on", exact: true })).toBeDisabled();
    // Not half-enrolled: off, no method, no backup codes, nothing audited, nothing mailed.
    expect(await mfaRow(fixture.userId)).toEqual(OFF);
    const mailedCount = await privateMfaInteraction("count enrolment mail", async () => (await mailedCodes(request, fixture.email)).length);
    expect(mailedCount).toBe(0);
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

type BackupRotationRow = { remaining: number; issued_at: string | null; regenerations: number; code_cleared: boolean };

async function backupRotationRow(userId: string): Promise<BackupRotationRow> {
  const { rows } = await withFixtureClient((client) => client.query<BackupRotationRow>(`
    SELECT COALESCE(jsonb_array_length(mfa_backup_codes), 0)::int AS remaining,
      mfa_backup_codes_generated_at::text AS issued_at,
      (SELECT count(*)::int FROM security_audit_logs
        WHERE user_id = $1 AND event_type = 'MFA_BACKUP_CODES_REGENERATED') AS regenerations,
      mfa_code IS NULL AND mfa_code_expiry IS NULL AS code_cleared
    FROM users WHERE id = $1`, [userId]));
  expect(rows).toHaveLength(1);
  return rows[0];
}

// Playwright input errors can include the value sent to fill(). Discard the
// original error rather than attaching a credential to a test failure.
async function privateMfaInteraction<T>(description: string, action: () => Promise<T>): Promise<T> {
  try {
    return await action();
  } catch {
    throw new Error(`MFA browser interaction failed: ${description}`);
  }
}

function nextCode(...args: Parameters<typeof readNextCode>): Promise<string> {
  return privateMfaInteraction("read the next code from the mail sink", () => readNextCode(...args));
}

async function withMfaSignIn<T>(
  browser: Browser, octet: number, fixture: CompletionFixture,
  action: (page: Page, context: BrowserContext) => Promise<T>,
): Promise<T> {
  const context = await contextFrom(browser, octet);
  try {
    const page = await context.newPage();
    await privateMfaInteraction("sign in with a password", () => fillPasswordAndSignIn(page, fixture));
    return await action(page, context);
  } finally {
    for (const page of context.pages()) await page.close();
    await context.unrouteAll({ behavior: "wait" });
    await context.close();
  }
}

test.describe("backup code regeneration", () => {
  test("regenerates backup codes after fresh step-up and replaces the one-use login set", async ({ browser, request }) => {
    const fixture = await createCompletionFixture();
    const oldCodes = await withMfaSignIn(browser, 110, fixture, async (page, context) => {
      await openEnrolment(page);
      const sent = await privateMfaInteraction("send the enrolment email with step-up", () => askForEnrolmentCode(page, fixture, true));
      expect(sent.status()).toBe(200);
      await moveTo(context, 111);
      const code = await nextCode(request, fixture.email, "settings", 0);
      return privateMfaInteraction("enrol and acknowledge the original backup codes", () => confirmEnrolment(page, code));
    });
    const original = await backupRotationRow(fixture.userId);
    expect(original).toMatchObject({ remaining: BACKUP_CODE_COUNT, regenerations: 0, code_cleared: true });
    expect(original.issued_at).not.toBeNull();

    const regeneratePath = `${MFA}/backup-codes/regenerate`;
    const newCodes = await withMfaSignIn(browser, 112, fixture, async (page, context) => {
      const loginCode = await nextCode(request, fixture.email, "login", 1);
      const signedIn = await privateMfaInteraction("verify sign-in with its mailed code", () => verifySignIn(page, loginCode, false));
      expect(signedIn.status()).toBe(200);
      await expectDashboard(page);
      await moveTo(context, 113);
      await page.goto("/settings/security");
      await expect(page.getByText(`${BACKUP_CODE_COUNT} backup codes left`, { exact: true })).toBeVisible();
      await page.getByRole("button", { name: "Create new backup codes", exact: true }).click();
      const regenerate = page.getByRole("dialog", { name: "Create new backup codes", exact: true });
      const sent = await finalAnswer(page, `${MFA}/code`, () => regenerate.getByRole("button", { name: "Send code", exact: true }).click());
      expect(sent.status()).toBe(200);
      const settingsCode = await nextCode(request, fixture.email, "settings", 2);
      const pending = await backupRotationRow(fixture.userId);
      expect(pending).toEqual({ ...original, code_cleared: false });
      await privateMfaInteraction("enter the mailed regeneration code", () =>
        regenerate.getByLabel("6-digit code from your email", { exact: true }).fill(settingsCode));
      await moveTo(context, 114); // Start a fresh strictLimiter bucket before challenge, grant, retry and status.
      const [challenge] = await Promise.all([
        page.waitForResponse(isCall(regeneratePath)),
        regenerate.getByRole("button", { name: "Create new codes", exact: true }).click(),
      ]);
      expect(challenge.status()).toBe(401);
      const refusal = await privateMfaInteraction("read the SETTINGS challenge", () => challenge.json()) as
        { error?: { code?: unknown } } | null;
      expect(refusal?.error?.code === "STEP_UP_REQUIRED", "regeneration first asks for a fresh SETTINGS grant").toBe(true);
      expect(await backupRotationRow(fixture.userId)).toEqual(pending);

      const stepUp = page.getByRole("dialog", { name: "Confirm it's you", exact: true });
      await privateMfaInteraction("enter the password for a fresh SETTINGS grant", () =>
        stepUp.getByLabel("Password", { exact: true }).fill(fixture.password));
      const [grant, regenerated] = await Promise.all([
        page.waitForResponse(isCall("/api/settings/security/step-up")),
        page.waitForResponse(isCall(regeneratePath)),
        stepUp.getByRole("button", { name: "Confirm", exact: true }).click(),
      ]);
      expect(grant.status()).toBe(200);
      expect(regenerated.status()).toBe(200);
      expect(regenerated.headers()["cache-control"]).toBe("no-store");
      const codes = await privateMfaInteraction("acknowledge the replacement backup codes", () => acknowledgeBackupCodes(page));
      await moveTo(context, 115);
      await page.reload();
      await expect(page.getByText(`${BACKUP_CODE_COUNT} backup codes left`, { exact: true })).toBeVisible();
      expect(await page.getByRole("list", { name: "Backup codes" }).count()).toBe(0);
      return codes;
    });

    expect(oldCodes.length).toBe(BACKUP_CODE_COUNT);
    expect(newCodes.length).toBe(BACKUP_CODE_COUNT);
    expect(new Set(newCodes).size).toBe(BACKUP_CODE_COUNT);
    expect(newCodes.every(code => /^[0-9A-F]{8}$/.test(code) && !oldCodes.includes(code)),
      "every replacement is well-formed and distinct from the original set").toBe(true);
    const rotated = await backupRotationRow(fixture.userId);
    expect(rotated).toMatchObject({ remaining: BACKUP_CODE_COUNT, regenerations: 1, code_cleared: true });
    expect(rotated.issued_at).not.toBeNull();
    expect(rotated.issued_at).not.toBe(original.issued_at);

    async function expectBackupRefused(octet: number, code: string, remaining: number): Promise<void> {
      await withMfaSignIn(browser, octet, fixture, async (page) => {
        const refused = await privateMfaInteraction("submit a backup code that should be refused", () => verifySignIn(page, code, true));
        expect(refused.status()).toBe(401);
        expect((await page.request.get("/api/accounts")).status()).toBe(401);
        expect(await backupRotationRow(fixture.userId)).toMatchObject({ remaining, regenerations: 1, issued_at: rotated.issued_at });
      });
    }

    await expectBackupRefused(116, oldCodes[0], BACKUP_CODE_COUNT);
    await withMfaSignIn(browser, 117, fixture, async (page) => {
      const accepted = await privateMfaInteraction("sign in with a replacement backup code", () => verifySignIn(page, newCodes[0], true));
      expect(accepted.status()).toBe(200);
      await expectDashboard(page);
      expect((await page.request.get("/api/accounts")).status()).toBe(200);
      expect(await backupRotationRow(fixture.userId)).toMatchObject({ remaining: BACKUP_CODE_COUNT - 1, regenerations: 1, issued_at: rotated.issued_at });
      await page.goto("/settings/security");
      await expect(page.getByText(`${BACKUP_CODE_COUNT - 1} backup codes left`, { exact: true })).toBeVisible();
    });
    await expectBackupRefused(118, newCodes[0], BACKUP_CODE_COUNT - 1);
  });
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
    const outcome = await privateMfaInteraction("read the sign-in outage response", () => login.json()) as
      { data?: { requiresMfa?: unknown; codeSent?: unknown } } | null;
    expect(outcome?.data?.requiresMfa === true, "sign-in still requires MFA").toBe(true);
    expect(outcome?.data?.codeSent === false, "sign-in reports that no code was sent").toBe(true);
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
    const mailedCount = await privateMfaInteraction("count sign-in mail", async () => (await mailedCodes(request, fixture.email)).length);
    expect(mailedCount).toBe(0);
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
