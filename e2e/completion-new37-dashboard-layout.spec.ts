import type { Locator, Response } from "@playwright/test";
import type { DashboardWidgetsPreferences } from "../shared/schema";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { expect, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";
import { expectReachable } from "./utils/reachable";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

const origin = loadTestTarget().server?.origin;
if (!origin) throw new Error("Dashboard layout acceptance requires the protected owned server origin");
const DISPLAY = "/api/settings/display";
const displayUrl = new URL(DISPLAY, origin);
const sessionUrl = new URL("/api/auth/session", origin);
const SAVE: SubmitStep = {
  name: "dashboard-budget-summary", method: "PUT", path: DISPLAY,
  corruptField: "dashboardWidgets.widgets.1.enabled", bindField: "dashboardWidgets.widgets.1.id",
  corruptWith: value => value === false ? true : undefined,
};

const budgetSummary = { id: "budget-summary", label: "Budget Summary", enabled: true };
const savedRecap = { id: "weekly-recap", label: "Saved weekly recap", enabled: false };
const investmentPortfolio = { id: "investments", label: "Investment Portfolio", enabled: true };
const weeklyRecap = { dayOfWeek: 4, includeGoals: false, includeRecurring: true };
const initialLayout = {
  version: 1, weeklyRecap,
  widgets: [
    savedRecap,
    budgetSummary,
    { id: "transactions-list", label: "Transactions List", enabled: true },
    { id: "spending-trend", label: "Spending Trend", enabled: true },
    { id: "top-merchants", label: "Top Merchants", enabled: true },
    { id: "net-worth", label: "Net Worth", enabled: true },
    { id: "annual-summary", label: "Annual Summary", enabled: true },
    { id: "recent-transactions", label: "Recent Transactions", enabled: true },
    { id: "cash-flow", label: "Cash Flow", enabled: true },
    { id: "recurring", label: "Recurring Expenses", enabled: true },
    { id: "spending-category", label: "Spending by Category", enabled: true },
    { id: "accounts", label: "Accounts", enabled: true },
    { id: "goals", label: "Goals", enabled: true },
    { id: "budget-status", label: "Budget Status", enabled: true },
    investmentPortfolio,
  ],
};
const untouchedDisplay = { theme: "dark", firstDayOfWeek: "Tuesday" };
const expectedPatch = {
  dashboardWidgets: {
    version: 1,
    widgets: initialLayout.widgets.map(widget => widget.id === budgetSummary.id ? { ...widget, enabled: false } : widget),
  },
};
const expectedLayout = { ...expectedPatch.dashboardWidgets, weeklyRecap };

type SavedLayout = DashboardWidgetsPreferences & { weeklyRecap?: typeof weeklyRecap };
type StoredDisplay = { userId: string; theme: string; firstDayOfWeek: string; dashboardWidgets: SavedLayout };
type DisplaySettings = StoredDisplay & { updatedAt: string };

function signedHeaders(fixture: CompletionFixture) {
  return { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId };
}

function expectSigned(response: Response, fixture: CompletionFixture) {
  const headers = response.request().headers();
  for (const [name, expected] of Object.entries(signedHeaders(fixture))) expect(headers[name]).toBe(expected);
}

function displaySettings(body: unknown, fixture: CompletionFixture): DisplaySettings {
  const envelope = body as { success?: boolean; data?: { settings?: DisplaySettings } } | null;
  expect(envelope?.success).toBe(true);
  const settings = envelope?.data?.settings;
  if (!settings) throw new Error("The response has no display settings");
  expect(settings.userId).toBe(fixture.userId);
  return settings;
}

async function freshDisplay(page: Page, fixture: CompletionFixture) {
  const response = await page.request.get(displayUrl.href, {
    headers: { ...signedHeaders(fixture), "Cache-Control": "no-cache" }, maxRedirects: 0,
  });
  expect(response.status()).toBe(200);
  return displaySettings(await response.json(), fixture);
}

async function seedDashboard(fixture: CompletionFixture) {
  await withFixtureClient(async client => {
    const household = await client.query("UPDATE households SET time_zone = 'Africa/Lusaka' WHERE id = $1", [fixture.householdId]);
    expect(household.rowCount).toBe(1);
    const display = await client.query(
      `UPDATE user_display_settings SET dashboard_widgets = $2::jsonb, theme = $3, first_day_of_week = $4
       WHERE user_id = $1 AND dashboard_widgets IS NULL`,
      [fixture.userId, JSON.stringify(initialLayout), untouchedDisplay.theme, untouchedDisplay.firstDayOfWeek],
    );
    expect(display.rowCount).toBe(1);
  });
}

function storedDisplay(fixture: CompletionFixture) {
  return withFixtureClient(async client => (await client.query<StoredDisplay>(
    `SELECT user_id AS "userId", theme, first_day_of_week AS "firstDayOfWeek", dashboard_widgets AS "dashboardWidgets"
     FROM user_display_settings WHERE user_id = $1`, [fixture.userId],
  )).rows);
}

function customizeDialog(page: Page) {
  return page.getByRole("dialog", { name: "Customize dashboard", exact: true });
}

async function openCustomize(page: Page) {
  const customize = page.getByRole("button", { name: "Customize", exact: true });
  await expect(customize).toBeEnabled();
  await customize.click();
  const dialog = customizeDialog(page);
  // This saved label and disabled state cannot come from the default layout.
  await expect(dialog.getByRole("switch", { name: savedRecap.label, exact: true })).toHaveAttribute("aria-checked", "false");
  return dialog.getByRole("switch", { name: budgetSummary.label, exact: true });
}

async function expectSwitchFits(control: Locator) {
  await expectReachable(control);
  await control.click({ trial: true });
  await expect.poll(() => control.evaluate(element => {
    const dialog = element.closest('[role="dialog"]');
    if (!dialog) throw new Error("The switch is outside Customize dashboard");
    const rect = element.getBoundingClientRect();
    const left = dialog.getBoundingClientRect().left + dialog.clientLeft;
    return {
      dialogFits: dialog.scrollWidth <= dialog.clientWidth + 1,
      switchFits: rect.left >= left - 1 && rect.right <= left + dialog.clientWidth + 1,
    };
  })).toEqual({ dialogFits: true, switchFits: true });
}

testWithMutants("a signed-in user hides a dashboard widget and keeps the layout after reload @phone", { corrupt: [SAVE] }, async page => {
  const fixture = await createCompletionFixture();
  await seedDashboard(fixture);

  let puts = 0;
  page.on("request", request => {
    const url = new URL(request.url());
    if (request.method() === "PUT" && url.origin === displayUrl.origin && url.pathname === DISPLAY) puts++;
  });
  await signInAs(page, fixture);
  const session = await page.request.get(sessionUrl.href, { maxRedirects: 0 });
  expect(session.status()).toBe(200);
  expect((await session.json()).data).toMatchObject({
    state: "ready", subject: { id: fixture.userId }, household: { id: fixture.householdId },
  });
  const baseline = await freshDisplay(page, fixture);
  expect(baseline).toMatchObject({ ...untouchedDisplay, dashboardWidgets: initialLayout });
  const dashboard = page.getByRole("main");
  const widgetCards = dashboard.locator("[aria-roledescription='sortable']:visible");
  const budgetPeriod = dashboard.getByRole("combobox", { name: "Budget period", exact: true, includeHidden: true });
  await expect(budgetPeriod).toBeVisible({ timeout: 20_000 });
  await expect(widgetCards).toHaveCount(initialLayout.widgets.filter(widget => widget.enabled).length);
  const budgetSwitch = await openCustomize(page);
  await expect(budgetSwitch).toHaveAttribute("aria-checked", "true");
  await expectSwitchFits(customizeDialog(page).getByRole("switch", { name: investmentPortfolio.label, exact: true }));
  await expectSwitchFits(budgetSwitch);
  expect(puts).toBe(0);

  const written = await submitStep(page, SAVE, () => budgetSwitch.click(), { bound: budgetSummary.id });
  expect(written.url()).toBe(displayUrl.href);
  expectSigned(written, fixture);
  expect(written.status()).toBe(200);
  expect(puts).toBe(1);
  // Capture the body before navigation, and leave assertions until after the observers.
  const acknowledgement: unknown = await written.json().catch(() => null);

  const observed: { api?: DisplaySettings; reload?: DisplaySettings } = {};
  await readBack(SAVE, "false", {
    // The mutant restores the initial boolean. Require the audit from this actual save as well as the stored value.
    db: () => storedValue(
      `SELECT s.dashboard_widgets #> '{widgets,1,enabled}' AS value
       FROM user_display_settings s
       JOIN audit_logs a ON a.user_id = s.user_id AND a.entity_id = s.user_id
       WHERE s.user_id = $1 AND s.dashboard_widgets #>> '{widgets,1,id}' = $2
         AND a.entity_type = 'display_settings' AND a.action = 'UPDATE'
         AND (a.details #> '{newValue,dashboardWidgets,widgets}') = (s.dashboard_widgets -> 'widgets')`,
      [fixture.userId, budgetSummary.id],
    ),
    api: async () => {
      observed.api = await freshDisplay(page, fixture);
      const widget = observed.api.dashboardWidgets.widgets[1];
      expect(widget.id).toBe(budgetSummary.id);
      expect(typeof widget.enabled).toBe("boolean");
      return responseValue(widget.enabled, "saved Budget Summary setting");
    },
    ui: async () => {
      const [response] = await Promise.all([
        page.waitForResponse(reply => reply.url() === displayUrl.href && reply.request().method() === "GET"),
        page.reload(),
      ]);
      expectSigned(response, fixture);
      expect(response.status()).toBe(200);
      observed.reload = displaySettings(await response.json(), fixture);
      const reloadedBudget = await openCustomize(page);
      await expect(reloadedBudget).toHaveAttribute("aria-checked", /^(true|false)$/);
      expect(puts).toBe(1);
      return responseValue(await reloadedBudget.getAttribute("aria-checked"), "reloaded Budget Summary switch");
    },
  });

  expect(written.request().postDataJSON()).toEqual(expectedPatch);
  expect(Boolean(written.request().headers()["x-csrf-token"])).toBe(true);
  const saved = displaySettings(acknowledgement, fixture);
  expect(saved).toEqual({ ...baseline, dashboardWidgets: expectedLayout, updatedAt: saved.updatedAt });
  expect(observed.api).toEqual(saved);
  expect(observed.reload).toEqual(saved);
  expect(await storedDisplay(fixture)).toEqual([
    { userId: fixture.userId, ...untouchedDisplay, dashboardWidgets: expectedLayout },
  ]);

  const dialog = customizeDialog(page);
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  // The sortable wrappers mount even while their lazy widget contents load.
  await expect(widgetCards).toHaveCount(expectedLayout.widgets.filter(widget => widget.enabled).length);
  const budgetLoading = dashboard.getByRole("status", { name: "Loading budget summary", exact: true, includeHidden: true });
  const budgetError = dashboard.getByRole("heading", { name: "Unable to load budget summary", exact: true, includeHidden: true });
  await expect(budgetPeriod.or(budgetLoading).or(budgetError)).toHaveCount(0);
  expect(puts).toBe(1);
});
