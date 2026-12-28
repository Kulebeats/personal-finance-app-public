import type { APIResponse, Request, Response, Route } from "@playwright/test";
import { test, expect, type Page } from "./protected-test";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";

const ownedOrigin = loadTestTarget().server?.origin;
if (!ownedOrigin) throw new Error("R05 browser acceptance requires the protected owned server origin");
const notificationPath = "/api/settings/notifications";
const recapPath = "/api/weekly-recap/settings";
const displayPath = "/api/settings/display";
const notificationSuccess = "Notification preferences updated successfully";
const recapSuccess = "Your submitted weekly recap preferences have been saved.";
const displaySuccess = "Display settings updated successfully";
// OPS-007: no saved day reads as Monday, the day the recap e-mail uses.
const defaultRecap = {
  enabled: true, emailEnabled: false, dayOfWeek: 1, includeGoals: true, includeRecurring: true,
};
/**
 * The recap day save (QA-01 R20.2, mutation-checked by scripts/e2e-mutation-check.mjs):
 * its corrupt mutant saves the next weekday (Thursday, 4, still a valid day).
 */
const RECAP_DAY_SAVE: SubmitStep = { name: "recap-day", method: "PATCH", path: recapPath, corruptField: "dayOfWeek" };

// As in the existing completion specs, retain synthetic fixtures for the
// coordinator's independent readback and owned-target cleanup. Never use an
// ambient DB: every fixture and SQL read goes through withFixtureClient's guard.
async function signIn(page: Page, fixture: CompletionFixture) {
  await page.goto("/login");
  await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible({ timeout: 30_000 });
  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/");
  const session = await page.request.get(`${ownedOrigin}/api/auth/session`);
  expect(session.status()).toBe(200);
  expect((await session.json()).data).toMatchObject({
    state: "ready", subject: { id: fixture.userId }, household: { id: fixture.householdId },
  });
}

function matchesRequest(request: Request, path: string, method: string) {
  const url = new URL(request.url());
  return url.origin === ownedOrigin && url.pathname === path && !url.search && request.method() === method;
}

function responseFor(page: Page, path: string, method: string) {
  return page.waitForResponse(response => matchesRequest(response.request(), path, method));
}

function signedHeaders(fixture: CompletionFixture) {
  return { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId };
}

function expectSigned(response: Response, fixture: CompletionFixture) {
  const headers = response.request().headers();
  for (const [name, value] of Object.entries(signedHeaders(fixture))) expect(headers[name]).toBe(value);
}

async function responseData(response: APIResponse | Response) {
  expect(response.status()).toBe(200);
  const body = await response.json();
  expect(body.success).toBe(true);
  return body.data;
}

async function openSettings(page: Page, fixture: CompletionFixture, section: string, path: string) {
  const pending = responseFor(page, path, "GET");
  await page.goto(`/settings/${section}`);
  const response = await pending;
  expectSigned(response, fixture);
  return responseData(response);
}

async function freshGet(page: Page, fixture: CompletionFixture, path: string) {
  const response = await page.request.get(`${ownedOrigin}${path}`, {
    headers: { ...signedHeaders(fixture), "Cache-Control": "no-cache" },
  });
  return responseData(response);
}

async function reloadSettings(page: Page, fixture: CompletionFixture, path: string) {
  const pending = responseFor(page, path, "GET");
  await page.reload();
  const response = await pending;
  expectSigned(response, fixture);
  return responseData(response);
}

async function save(page: Page, fixture: CompletionFixture, path: string, method: string, name: string, patch: unknown, success: string) {
  const pending = responseFor(page, path, method);
  await page.getByRole("button", { name, exact: true }).click();
  const response = await pending;
  expectSigned(response, fixture);
  const data = await responseData(response);
  expect(response.request().postDataJSON()).toEqual(patch);
  expect(Boolean(response.request().headers()["x-csrf-token"])).toBe(true);
  await expect(page.getByText(success, { exact: true })).toBeVisible();
  return data;
}

async function saveDisplay(page: Page, fixture: CompletionFixture, baseline: Record<string, unknown>, patch: object) {
  const { settings } = await save(page, fixture, displayPath, "PUT", "Save display settings", patch, displaySuccess);
  expect(settings).toEqual({ ...baseline, ...patch, userId: fixture.userId, updatedAt: settings.updatedAt });
  expect((await freshGet(page, fixture, displayPath)).settings).toEqual(settings);
  return settings;
}

type NotificationRow = {
  id: string; user_id: string; notification_type: string; in_app_enabled: boolean;
  email_enabled: boolean; push_enabled: boolean; threshold_amount: string | null;
  updated_at: string;
};

async function readNotification(fixture: CompletionFixture, type = "large_transaction") {
  return withFixtureClient(async client => (await client.query<NotificationRow>(`SELECT id, user_id,
    notification_type, in_app_enabled, email_enabled, push_enabled, threshold_amount::text,
    updated_at::text FROM user_notification_preferences
    WHERE user_id=$1 AND notification_type=$2 ORDER BY id`, [fixture.userId, type])).rows);
}

async function readDisplay(fixture: CompletionFixture) {
  return withFixtureClient(async client => (await client.query<{
    user_id: string; first_day_of_week: string; theme: string;
    dashboard_widgets: { weeklyRecap?: { dayOfWeek: number; includeGoals: boolean; includeRecurring: boolean } } | null;
    updated_at: string;
  }>(`SELECT user_id, first_day_of_week, theme, dashboard_widgets, updated_at::text
    FROM user_display_settings WHERE user_id=$1`, [fixture.userId])).rows);
}

async function choose(page: Page, name: string, option: string) {
  await page.getByRole("combobox", { name, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

type SyntheticReply = { status: number; body: unknown };

async function interceptOneSave(page: Page, path: string, method: string, reply: SyntheticReply) {
  const exactUrl = `${ownedOrigin}${path}`;
  let intercepted = 0;
  const handler = async (route: Route) => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== ownedOrigin || url.pathname !== path || url.search ||
      request.method() !== method || intercepted !== 0) return route.fallback();
    expect(url.href).toBe(exactUrl);
    intercepted++;
    // Page handlers precede the protected context handler. Fulfill locally
    // BEFORE dispatch; never fetch/continue a write and then fabricate failure.
    // All other requests fall back to the existing origin/redirect/egress guard.
    await route.fulfill({ status: reply.status, contentType: "application/json", body: JSON.stringify(reply.body) });
  };
  await page.route(exactUrl, handler);
  return async () => {
    await page.unroute(exactUrl, handler);
    expect(intercepted).toBe(1);
  };
}

testWithMutants("notification threshold, independent recap day and display saves persist through fresh reads and reloads", { corrupt: [RECAP_DAY_SAVE] }, async (page) => {
  const fixture = await createCompletionFixture();
  await signIn(page, fixture);
  await openSettings(page, fixture, "notifications", notificationPath);
  const threshold = page.getByRole("spinbutton", { name: "Amount threshold for Large Transactions", exact: true });
  const inApp = page.getByRole("switch", { name: "Enable Large Transactions in-app notifications", exact: true });
  await expect(threshold).toHaveValue("");
  await expect(inApp).toBeChecked();
  await threshold.fill("250.50");
  await save(page, fixture, notificationPath, "PUT", "Save notification preferences", {
    preferences: [{ notificationType: "large_transaction", thresholdAmount: "250.50" }],
  }, notificationSuccess);
  expect(await readNotification(fixture)).toEqual([expect.objectContaining({
    user_id: fixture.userId, notification_type: "large_transaction", threshold_amount: "250.50",
    in_app_enabled: true, email_enabled: false, push_enabled: false,
  })]);

  // A new document removes the previous success toast and reloads the baseline.
  await reloadSettings(page, fixture, notificationPath);
  await expect(threshold).toHaveValue("250.50");
  await inApp.click();
  await save(page, fixture, notificationPath, "PUT", "Save notification preferences", {
    preferences: [{ notificationType: "large_transaction", inAppEnabled: false }],
  }, notificationSuccess);
  const notificationBeforeDisplay = await readNotification(fixture);
  expect(notificationBeforeDisplay).toEqual([expect.objectContaining({ threshold_amount: "250.50", in_app_enabled: false })]);
  expect((await freshGet(page, fixture, notificationPath)).preferences).toContainEqual(expect.objectContaining({
    userId: fixture.userId, notificationType: "large_transaction", thresholdAmount: "250.50", inAppEnabled: false,
  }));

  const { settings: initialDisplay } = await openSettings(page, fixture, "display", displayPath);
  const [initialDisplayRow] = await readDisplay(fixture);
  expect(initialDisplay).toMatchObject({ userId: fixture.userId, firstDayOfWeek: "Sunday", theme: "system" });
  await expect(page.getByRole("combobox", { name: "Select first day of week", exact: true })).toContainText("Sunday");
  await expect(page.getByRole("combobox", { name: "Select theme preference", exact: true })).toContainText("System");
  await choose(page, "Select first day of week", "Monday");
  await choose(page, "Select theme preference", "Dark");
  const mondayDisplay = await saveDisplay(page, fixture, initialDisplay, { firstDayOfWeek: "Monday", theme: "dark" });
  const mondayRows = await readDisplay(fixture);
  expect(mondayRows).toEqual([{
    ...initialDisplayRow, user_id: fixture.userId, first_day_of_week: "Monday", theme: "dark", updated_at: mondayRows[0]?.updated_at,
  }]);
  expect(await readNotification(fixture)).toEqual(notificationBeforeDisplay);

  expect(await openSettings(page, fixture, "weekly-recap", recapPath)).toEqual(defaultRecap);
  await expect(page.getByRole("combobox", { name: "Recap Day", exact: true })).toContainText("Monday");
  await choose(page, "Recap Day", "Wednesday");
  await page.getByRole("switch", { name: "Include Goals Progress", exact: true }).click();
  await page.getByRole("switch", { name: "Include Upcoming Bills", exact: true }).click();
  const recapPatch = { dayOfWeek: 3, includeGoals: false, includeRecurring: false };
  const recapResponse = await submitStep(page, RECAP_DAY_SAVE,
    () => page.getByRole("button", { name: "Save Changes", exact: true }).click());
  expect(recapResponse.status()).toBe(200);
  expectSigned(recapResponse, fixture);
  // Read back first: everything below assumes the saved day is Wednesday (3).
  await readBack(RECAP_DAY_SAVE, String(recapPatch.dayOfWeek), {
    db: () => storedValue(`SELECT dashboard_widgets->'weeklyRecap'->>'dayOfWeek' AS value
      FROM user_display_settings WHERE user_id=$1`, [fixture.userId]),
    api: async () => responseValue((await freshGet(page, fixture, recapPath)).dayOfWeek, "dayOfWeek"),
  });
  const expectedRecap = { ...defaultRecap, ...recapPatch };
  expect(recapResponse.request().postDataJSON()).toEqual(recapPatch);
  expect(Boolean(recapResponse.request().headers()["x-csrf-token"])).toBe(true);
  expect(await responseData(recapResponse)).toEqual(expectedRecap);
  await expect(page.getByText(recapSuccess, { exact: true })).toBeVisible();
  const displayAfterRecap = await readDisplay(fixture);
  expect(displayAfterRecap).toEqual([{
    ...mondayRows[0], dashboard_widgets: { weeklyRecap: recapPatch }, updated_at: displayAfterRecap[0]?.updated_at,
  }]);
  const recapNotification = await readNotification(fixture, "weekly_recap");
  expect(recapNotification).toEqual([expect.objectContaining({
    user_id: fixture.userId, notification_type: "weekly_recap", in_app_enabled: true,
    email_enabled: false, push_enabled: false, threshold_amount: null,
  })]);
  expect(await readNotification(fixture)).toEqual(notificationBeforeDisplay);
  expect(await freshGet(page, fixture, recapPath)).toEqual(expectedRecap);
  expect(await reloadSettings(page, fixture, recapPath)).toEqual(expectedRecap);
  await expect(page.getByRole("combobox", { name: "Recap Day", exact: true })).toContainText("Wednesday");
  await expect(page.getByRole("switch", { name: "Include Goals Progress", exact: true })).not.toBeChecked();
  await expect(page.getByRole("switch", { name: "Include Upcoming Bills", exact: true })).not.toBeChecked();

  const { settings: recapDisplay } = await openSettings(page, fixture, "display", displayPath);
  expect(recapDisplay).toEqual({
    ...mondayDisplay, dashboardWidgets: displayAfterRecap[0].dashboard_widgets, updatedAt: recapDisplay.updatedAt,
  });
  await expect(page.getByRole("combobox", { name: "Select first day of week", exact: true })).toContainText("Monday");
  await expect(page.getByRole("combobox", { name: "Select theme preference", exact: true })).toContainText("Dark");
  await choose(page, "Select first day of week", "Sunday");
  const sundayDisplay = await saveDisplay(page, fixture, recapDisplay, { firstDayOfWeek: "Sunday" });
  const sundayRows = await readDisplay(fixture);
  expect(sundayRows).toEqual([{
    ...displayAfterRecap[0], first_day_of_week: "Sunday", theme: "dark", updated_at: sundayRows[0]?.updated_at,
  }]);
  expect(await readNotification(fixture)).toEqual(notificationBeforeDisplay);
  expect(await readNotification(fixture, "weekly_recap")).toEqual(recapNotification);
  expect(await freshGet(page, fixture, recapPath)).toEqual(expectedRecap);
  expect(await openSettings(page, fixture, "weekly-recap", recapPath)).toEqual(expectedRecap);
  await expect(page.getByRole("combobox", { name: "Recap Day", exact: true })).toContainText("Wednesday");
  await expect(page.getByRole("switch", { name: "Include Goals Progress", exact: true })).not.toBeChecked();

  await openSettings(page, fixture, "notifications", notificationPath);
  await expect(threshold).toHaveValue("250.50");
  await expect(inApp).not.toBeChecked();
  await threshold.fill("");
  await save(page, fixture, notificationPath, "PUT", "Save notification preferences", {
    preferences: [{ notificationType: "large_transaction", thresholdAmount: null }],
  }, notificationSuccess);
  const notificationAfterClear = await readNotification(fixture);
  expect(notificationAfterClear).toEqual([expect.objectContaining({ threshold_amount: null, in_app_enabled: false })]);
  expect(await readNotification(fixture, "weekly_recap")).toEqual(recapNotification);
  expect(await freshGet(page, fixture, recapPath)).toEqual(expectedRecap);
  await reloadSettings(page, fixture, notificationPath);
  await expect(threshold).toHaveValue("");
  await expect(inApp).not.toBeChecked();
  const notificationsAfterClear = (await freshGet(page, fixture, notificationPath)).preferences;
  expect(notificationsAfterClear).toContainEqual(expect.objectContaining({
    notificationType: "large_transaction", thresholdAmount: null, inAppEnabled: false,
  }));

  expect((await openSettings(page, fixture, "display", displayPath)).settings).toEqual(sundayDisplay);
  const theme = page.getByRole("combobox", { name: "Select theme preference", exact: true });
  await expect(theme).toContainText("Dark");
  await choose(page, "Select theme preference", "Light Gray (Soft)");
  const softDisplay = await saveDisplay(page, fixture, sundayDisplay, { theme: "light-gray" });
  const softRows = await readDisplay(fixture);
  expect(softRows).toEqual([{ ...sundayRows[0], theme: "light-gray", updated_at: softRows[0]?.updated_at }]);
  expect((await reloadSettings(page, fixture, displayPath)).settings).toEqual(softDisplay);
  await expect(theme).toContainText("Light Gray (Soft)");
  await expect(page.getByRole("combobox", { name: "Select first day of week", exact: true })).toContainText("Sunday");
  expect(await readNotification(fixture)).toEqual(notificationAfterClear);
  expect(await readNotification(fixture, "weekly_recap")).toEqual(recapNotification);
  const notificationsAfterTheme = (await freshGet(page, fixture, notificationPath)).preferences;
  expect(notificationsAfterTheme).toHaveLength(notificationsAfterClear.length);
  expect(notificationsAfterTheme).toEqual(expect.arrayContaining(notificationsAfterClear));
  expect(await freshGet(page, fixture, recapPath)).toEqual(expectedRecap);
});

for (const failure of ["HTTP failure", "malformed success", "contradictory success"] as const) {
  test(`notification ${failure} retains the draft without persistence or false success, then retries`, async ({ page }) => {
    const fixture = await createCompletionFixture();
    await signIn(page, fixture);
    await openSettings(page, fixture, "notifications", notificationPath);
    const before = await readNotification(fixture);
    expect(before).toEqual([]);
    const threshold = page.getByRole("spinbutton", { name: "Amount threshold for Large Transactions", exact: true });
    const inApp = page.getByRole("switch", { name: "Enable Large Transactions in-app notifications", exact: true });
    await threshold.fill("250.50");
    await inApp.click();
    const patch = { preferences: [{ notificationType: "large_transaction", thresholdAmount: "250.50", inAppEnabled: false }] };
    const error = failure === "HTTP failure" ? "Synthetic notification save failure" : "Invalid notification preferences response";
    // The toast shows plain copy (client/src/lib/errorCopy.ts), never the server's or the validator's own text.
    const shown = failure === "HTTP failure"
      ? "Something went wrong on our side. Try again in a moment."
      : "Your change may not have been saved. Check it and try again.";
    const reply = failure === "HTTP failure" ? { status: 503, body: {
      success: false, error: { code: "SYNTHETIC_R05_FAILURE", message: error },
    } } : { status: 200, body: { success: true, data: { preferences: failure === "malformed success" ? {} : [{
      id: fixture.userId, userId: fixture.userId, notificationType: "large_transaction",
      inAppEnabled: true, emailEnabled: false, pushEnabled: false, thresholdAmount: "250.50",
      createdAt: "2026-10-31T00:00:00.000Z", updatedAt: "2026-10-31T00:00:00.000Z",
    }] } } };
    const release = await interceptOneSave(page, notificationPath, "PUT", reply);
    try {
      const rejected = responseFor(page, notificationPath, "PUT");
      await page.getByRole("button", { name: "Save notification preferences", exact: true }).click();
      const response = await rejected;
      expect(response.status()).toBe(reply.status);
      expectSigned(response, fixture);
      expect(response.request().postDataJSON()).toEqual(patch);
      await expect(page.getByText("Action failed", { exact: true })).toBeVisible();
      await expect(page.getByText(shown, { exact: true })).toBeVisible();
      await expect(page.getByText(error, { exact: true })).toHaveCount(0);
      await expect(page.getByText(notificationSuccess, { exact: true })).toHaveCount(0);
      await expect(threshold).toHaveValue("250.50");
      await expect(inApp).not.toBeChecked();
      await expect(page.getByRole("button", { name: "Save notification preferences", exact: true })).toBeEnabled();
      expect(await readNotification(fixture)).toEqual(before);
      expect((await freshGet(page, fixture, notificationPath)).preferences.filter(
        (row: { notificationType: string }) => row.notificationType === "large_transaction")).toEqual([]);
    } finally { await release(); }

    await save(page, fixture, notificationPath, "PUT", "Save notification preferences", patch, notificationSuccess);
    expect(await readNotification(fixture)).toEqual([expect.objectContaining({
      user_id: fixture.userId, notification_type: "large_transaction", threshold_amount: "250.50",
      in_app_enabled: false, email_enabled: false, push_enabled: false,
    })]);
    await reloadSettings(page, fixture, notificationPath);
    await expect(threshold).toHaveValue("250.50");
    await expect(inApp).not.toBeChecked();
    expect((await freshGet(page, fixture, notificationPath)).preferences).toContainEqual(expect.objectContaining({
      userId: fixture.userId, notificationType: "large_transaction", thresholdAmount: "250.50", inAppEnabled: false,
    }));
  });

  test(`recap ${failure} retains the draft without persistence or false success, then retries`, async ({ page }) => {
    const fixture = await createCompletionFixture();
    await signIn(page, fixture);
    await openSettings(page, fixture, "weekly-recap", recapPath);
    const displayBefore = await readDisplay(fixture);
    const notificationBefore = await readNotification(fixture, "weekly_recap");
    expect(notificationBefore).toEqual([]);
    expect(await freshGet(page, fixture, recapPath)).toEqual(defaultRecap);
    await choose(page, "Recap Day", "Wednesday");
    await page.getByRole("switch", { name: "Include Goals Progress", exact: true }).click();
    const patch = { dayOfWeek: 3, includeGoals: false };
    const diagnostic = "Synthetic recap save failure";
    const shown = failure === "HTTP failure"
      ? "Weekly recap settings are temporarily unavailable. Check the current settings before retrying."
      : "Invalid weekly recap settings response. Please try again.";
    const reply = failure === "HTTP failure" ? { status: 503, body: {
      success: false, error: { code: "SYNTHETIC_R05_FAILURE", message: diagnostic },
    } } : { status: 200, body: { success: true, data: failure === "malformed success"
      ? { dayOfWeek: 3 } : { ...defaultRecap, dayOfWeek: 2, includeGoals: false } } };
    const recapCard = page.getByText("Configure your weekly financial summary preferences", { exact: true })
      .locator("xpath=../..");
    const inlineError = recapCard.getByRole("alert");
    const release = await interceptOneSave(page, recapPath, "PATCH", reply);
    try {
      // Observe the recheck from the browser before the later, independent API read.
      // Match its request start so a read already in flight before the rejection cannot count.
      let patchAnswered = false;
      const rejected = page.waitForResponse(response => {
        if (!matchesRequest(response.request(), recapPath, "PATCH")) return false;
        patchAnswered = true;
        return true;
      });
      const recheck = page.waitForRequest(request => patchAnswered && matchesRequest(request, recapPath, "GET"));
      const [response, reread] = await Promise.all([
        rejected, recheck, page.getByRole("button", { name: "Save Changes", exact: true }).click(),
      ]);
      expect(response.status()).toBe(reply.status);
      expectSigned(response, fixture);
      expect(response.request().postDataJSON()).toEqual(patch);
      await expect(inlineError).toBeVisible();
      await expect(inlineError).toHaveText(shown);
      await expect(page.getByText(diagnostic)).toHaveCount(0);
      await expect(page.getByText(recapSuccess, { exact: true })).toHaveCount(0);
      const baseline = await reread.response();
      if (!baseline) throw new Error("The automatic weekly recap recheck had no response");
      expectSigned(baseline, fixture);
      expect(await responseData(baseline)).toEqual(defaultRecap);
      await expect(page.getByRole("combobox", { name: "Recap Day", exact: true })).toContainText("Wednesday");
      await expect(page.getByRole("switch", { name: "Include Goals Progress", exact: true })).not.toBeChecked();
      await expect(page.getByRole("button", { name: "Save Changes", exact: true })).toBeEnabled();
      expect(await readDisplay(fixture)).toEqual(displayBefore);
      expect(await readNotification(fixture, "weekly_recap")).toEqual(notificationBefore);
      expect(await freshGet(page, fixture, recapPath)).toEqual(defaultRecap);
    } finally { await release(); }

    await save(page, fixture, recapPath, "PATCH", "Save Changes", patch, recapSuccess);
    expect(await readDisplay(fixture)).toEqual([expect.objectContaining({
      first_day_of_week: "Sunday", dashboard_widgets: {
        weeklyRecap: { dayOfWeek: 3, includeGoals: false, includeRecurring: true },
      },
    })]);
    expect(await readNotification(fixture, "weekly_recap")).toEqual([expect.objectContaining({
      user_id: fixture.userId, notification_type: "weekly_recap", in_app_enabled: true,
      email_enabled: false, push_enabled: false, threshold_amount: null,
    })]);
    expect(await freshGet(page, fixture, recapPath)).toEqual({ ...defaultRecap, ...patch });
    await reloadSettings(page, fixture, recapPath);
    await expect(page.getByRole("alert")).toHaveCount(0);
    await expect(page.getByText(shown, { exact: true })).toHaveCount(0);
    await expect(page.getByRole("combobox", { name: "Recap Day", exact: true })).toContainText("Wednesday");
    await expect(page.getByRole("switch", { name: "Include Goals Progress", exact: true })).not.toBeChecked();
  });
}
