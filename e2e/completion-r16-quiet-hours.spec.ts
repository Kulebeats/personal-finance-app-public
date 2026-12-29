import type { APIResponse, Locator, Response } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const QUIET_HOURS = "/api/notifications/quiet-hours";
const SAVE: SubmitStep = { name: "quiet-hours-enabled", method: "PUT", path: QUIET_HOURS, corruptField: "enabled" };
const DEFAULTS = { enabled: false, startTime: "22:00", endTime: "07:00", timezone: "UTC" };
const OVERNIGHT = { enabled: true, startTime: "23:15", endTime: "05:45", timezone: "Asia/Tokyo" };
const UTC_LABEL = "UTC+00:00 Coordinated Universal Time";
const TOKYO_LABEL = "UTC+09:00 Tokyo";

type QuietHours = typeof DEFAULTS;
type StoredQuietHours = Omit<QuietHours, "enabled"> & { userId: string; enabled: boolean | null };

function signedHeaders(fixture: CompletionFixture) {
  return { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId };
}

function expectSigned(response: Response, fixture: CompletionFixture) {
  const headers = response.request().headers();
  for (const [name, expected] of Object.entries(signedHeaders(fixture))) expect(headers[name]).toBe(expected);
}

function browserRead(page: Page, url: URL) {
  return page.waitForResponse(response => response.url() === url.href && response.request().method() === "GET");
}

async function settingsData(response: APIResponse | Response): Promise<QuietHours> {
  expect(response.status()).toBe(200);
  const body = await response.json() as { success: boolean; data: QuietHours };
  expect(body.success).toBe(true);
  return body.data;
}

async function independentRead(page: Page, url: URL, fixture: CompletionFixture) {
  return settingsData(await page.request.get(url.href, {
    headers: { ...signedHeaders(fixture), "Cache-Control": "no-cache" }, maxRedirects: 0,
  }));
}

function storedQuietHours(fixture: CompletionFixture) {
  return withFixtureClient(async client => (await client.query<StoredQuietHours>(
    `SELECT user_id AS "userId", enabled, start_time::text AS "startTime", end_time::text AS "endTime", timezone
     FROM user_quiet_hours WHERE user_id = $1`, [fixture.userId],
  )).rows);
}

function quietHoursAudit(fixture: CompletionFixture) {
  return withFixtureClient(async client => (await client.query(
    `SELECT user_id, household_id, entity_type, entity_id, action, details FROM audit_logs
     WHERE entity_type = 'quiet_hours' AND (user_id = $1 OR entity_id = $1 OR household_id = $2)`,
    [fixture.userId, fixture.householdId],
  )).rows);
}

const enabledSwitch = (form: Locator) => form.getByRole("switch", { name: "Use quiet hours", exact: true });
const startTime = (form: Locator) => form.getByLabel("Start time", { exact: true });
const endTime = (form: Locator) => form.getByLabel("End time", { exact: true });
const timeZone = (form: Locator) => form.getByRole("combobox", { name: "Time zone for quiet hours", exact: true });

async function expectRendered(form: Locator, settings: QuietHours, zoneLabel: string) {
  await expect(enabledSwitch(form)).toBeChecked({ checked: settings.enabled });
  await expect(startTime(form)).toHaveValue(settings.startTime);
  await expect(endTime(form)).toHaveValue(settings.endTime);
  await expect(timeZone(form)).toHaveText(zoneLabel);
}

testWithMutants("a signed-in user reviews and saves overnight quiet hours once", { corrupt: [SAVE] }, async page => {
  const fixture = await createCompletionFixture();
  await signInAs(page, fixture);
  const url = new URL(QUIET_HOURS, page.url());
  let puts = 0;
  page.on("request", request => {
    const target = new URL(request.url());
    if (request.method() === "PUT" && target.origin === url.origin && target.pathname === url.pathname) puts += 1;
  });

  const [initialRead] = await Promise.all([browserRead(page, url), page.goto("/settings/notifications")]);
  expectSigned(initialRead, fixture);
  expect(await settingsData(initialRead)).toEqual(DEFAULTS);
  await expect(page.getByRole("heading", { name: "Quiet Hours", exact: true })).toBeVisible();
  const form = page.locator("form").filter({ has: page.getByRole("switch", { name: "Use quiet hours", exact: true }) });
  const save = form.getByRole("button", { name: "Save quiet hours", exact: true });
  await expectRendered(form, DEFAULTS, UTC_LABEL);
  await expect(save).toBeDisabled();
  expect(await storedQuietHours(fixture)).toEqual([]);
  expect(await quietHoursAudit(fixture)).toEqual([]);
  expect(puts).toBe(0);

  await enabledSwitch(form).click();
  await startTime(form).fill(OVERNIGHT.startTime);
  await endTime(form).fill(OVERNIGHT.startTime);
  await timeZone(form).click();
  await page.getByRole("option", { name: TOKYO_LABEL, exact: true }).click();
  await expect(form.getByRole("alert")).toHaveText("The start and end times must be different.");
  await expect(save).toBeDisabled();
  // Exercise the form's submit handler as well as the disabled button.
  await form.evaluate(element => {
    if (!(element instanceof HTMLFormElement)) throw new Error("The quiet hours form is missing");
    element.requestSubmit();
  });
  expect(await independentRead(page, url, fixture)).toEqual(DEFAULTS);
  expect(await storedQuietHours(fixture)).toEqual([]);
  expect(await quietHoursAudit(fixture)).toEqual([]);
  expect(puts).toBe(0);

  await endTime(form).fill(OVERNIGHT.endTime);
  await expect(form.getByRole("alert")).toHaveCount(0);
  await expect(form.getByText("These hours run overnight and end the next day.", { exact: true })).toBeVisible();
  await expect(save).toBeEnabled();
  expect(puts).toBe(0);
  // Capture the transient toast during submission. A mutant can fail at read-back without awaiting it.
  const savedToast = page.getByText("Quiet hours saved", { exact: true }).waitFor({ state: "visible" })
    .then(() => true, () => false);
  const written = await submitStep(page, SAVE, () => save.click());
  expect(written.status()).toBe(200);
  expect(written.url()).toBe(url.href);
  expectSigned(written, fixture);

  // The server accepts either boolean. Read the user's stored value before checking the acknowledgement or UI.
  const observed: { api?: QuietHours; rows?: StoredQuietHours[] } = {};
  await readBack(SAVE, String(OVERNIGHT.enabled), {
    api: async () => {
      observed.api = await independentRead(page, url, fixture);
      return responseValue(observed.api.enabled, "saved quiet hours enabled");
    },
    db: async () => {
      observed.rows = await storedQuietHours(fixture);
      expect(observed.rows).toHaveLength(1);
      return responseValue(observed.rows[0].enabled, "stored quiet hours enabled");
    },
  });

  expect(await savedToast, "the save showed a quiet hours confirmation").toBe(true);
  await expect(save).toBeDisabled();
  expect(written.request().postDataJSON()).toEqual(OVERNIGHT);
  expect(Boolean(written.request().headers()["x-csrf-token"])).toBe(true);
  expect(await settingsData(written)).toEqual(OVERNIGHT);
  expect(observed.api).toEqual(OVERNIGHT);
  expect(observed.rows).toEqual([{
    userId: fixture.userId, ...OVERNIGHT, startTime: `${OVERNIGHT.startTime}:00`, endTime: `${OVERNIGHT.endTime}:00`,
  }]);
  const audit = [{
    user_id: fixture.userId, household_id: fixture.householdId, entity_type: "quiet_hours", entity_id: fixture.userId,
    action: "UPDATE",
    details: {
      oldValue: DEFAULTS,
      newValue: OVERNIGHT,
      changes: {
        enabled: { from: DEFAULTS.enabled, to: OVERNIGHT.enabled },
        startTime: { from: DEFAULTS.startTime, to: OVERNIGHT.startTime },
        endTime: { from: DEFAULTS.endTime, to: OVERNIGHT.endTime },
        timezone: { from: DEFAULTS.timezone, to: OVERNIGHT.timezone },
      },
    },
  }];
  expect(await quietHoursAudit(fixture)).toEqual(audit);
  expect(puts).toBe(1);

  const [reloaded] = await Promise.all([browserRead(page, url), page.reload()]);
  expectSigned(reloaded, fixture);
  expect(await settingsData(reloaded)).toEqual(OVERNIGHT);
  await expectRendered(form, OVERNIGHT, TOKYO_LABEL);
  await expect(form.getByText("These hours run overnight and end the next day.", { exact: true })).toBeVisible();
  await expect(save).toBeDisabled();
  expect(await quietHoursAudit(fixture)).toEqual(audit);
  expect(puts).toBe(1);
});
