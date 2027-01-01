/**
 * Reports E2E Tests
 *
 * Exercises the reports feature as it is actually shipped
 * (client/src/pages/Reports.tsx + client/src/features/reports/**):
 * - The annual dashboard, which is the default (and only registered)
 *   `/reports` route - there are no `/reports/annual`, `/reports/spending`,
 *   `/reports/cashflow`, `/reports/net-worth`, etc. sub-routes; those tabs
 *   are client-side state on a single page (see client/src/App.tsx, which
 *   only registers `/reports`)
 * - Switching tabs (Spending, Net Worth) and seeing the real summary cards
 * - Signed current net worth with priced and unpriced investment holdings
 * - Read-only annual Net Worth and Financial Health for a prior year
 * - Signed goal contributions, net savings and debt repayments for a completed year
 * - The Customize and Export dropdown menus
 * - The Export History panel toggle
 *
 * The previous version of this file asserted on fictional `data-testid`
 * attributes (`annual-income`, `spending-chart`, `cashflow-chart`, ...) and
 * navigated to routes that return the 404 page. None of that matched the
 * shipped UI or router.
 *
 * Each test signs in as a fresh synthetic household. The summary card cases
 * seed income and an expense, and the net-worth cases seed account balances
 * and a holding. The onboarding journeys assert the "Welcome to Your Reports
 * Dashboard" dialog and dismiss it with "Skip for Now". The read-only annual
 * journeys seed completed setup and perform no app mutations after login.
 *
 * Gated in `test:e2e:smoke` (QA-01). The annual dashboard is the heaviest
 * bundle in the app, so the first paint gets a long timeout rather than a
 * best-effort warm-up whose failure was ignored.
 */

import { randomUUID } from "node:crypto";
import type { MoneyDto } from "../shared/money";
import type {
  ReportWidgetPreferences,
  ReportsAnnualResponse,
  ReportsFinancialRatiosResponse,
  ReportsNetWorthResponse,
  ReportsSubcategoryBreakdownResponse,
} from "../shared/reports";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { exactKwacha, kwacha } from "./utils/observe";

/** The annual dashboard is the heaviest first paint; a cold server can take this long. */
const FIRST_PAINT_MS = 90_000;

async function householdWithActivity(): Promise<CompletionFixture> {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private) VALUES ($1, $2, 'Synthetic reports account', 'checking', 1000, 'ZMW', false)",
        [accountId, fixture.householdId]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, 'Synthetic groceries', 120.00, 'ZMW', 'expense', current_date)`,
      [fixture.householdId, accountId, fixture.expenseCategoryId, fixture.userId]);
      await client.query(`INSERT INTO transactions (household_id, account_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, 'Synthetic salary', 900.00, 'ZMW', 'income', current_date)`,
      [fixture.householdId, accountId, fixture.userId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return fixture;
}

async function skipOnboarding(page: Page): Promise<void> {
  // It opens after the widget-preferences query resolves, not on first paint.
  const onboarding = page.getByRole("dialog", { name: /welcome to your reports dashboard/i });
  await expect(onboarding).toBeVisible({ timeout: FIRST_PAINT_MS });
  await onboarding.getByRole("button", { name: /skip for now/i }).click();
  await expect(onboarding).toBeHidden();
}

async function householdWithNetWorth(price: "2.0000" | null): Promise<CompletionFixture> {
  // FIN-14 signed-liabilities fixture. With no captures, Reports uses the current valuation.
  const fixture = await createCompletionFixture();
  const brokerageId = randomUUID();
  const securityId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, is_asset, initial_balance, balance)
        VALUES (DEFAULT, $1, $2, 'Synthetic FIN-14 checking', 'checking', 'ZMW', true, 1000.00, 1000.00),
               (DEFAULT, $1, $2, 'Synthetic FIN-14 owed card', 'credit', 'ZMW', false, 300.00, 300.00),
               (DEFAULT, $1, $2, 'Synthetic FIN-14 overpaid card', 'credit', 'ZMW', false, -50.00, -50.00),
               ($3, $1, $2, 'Synthetic FIN-14 brokerage', 'investment', 'ZMW', true, 0.00, 0.00)`,
      [fixture.householdId, fixture.userId, brokerageId]);
      await client.query(`INSERT INTO securities (id, symbol, name, type, currency, current_price)
        VALUES ($1, $2, 'Synthetic FIN-14 stock', 'stock', 'ZMW', $3)`, [securityId, `FN${securityId.slice(0, 8)}`, price]);
      await client.query(`INSERT INTO holdings (household_id, account_id, security_id, quantity, cost_basis)
        VALUES ($1, $2, $3, 10, 0.00)`, [fixture.householdId, brokerageId, securityId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return fixture;
}

const zmw = (amount: string): MoneyDto => ({ amount, currency: "ZMW" });

async function openNetWorth(page: Page, fixture: CompletionFixture) {
  const year = new Date().getUTCFullYear();
  const range = { from: `${year}-01-01`, to: `${year}-12-31`, interval: "month" };
  await signInAs(page, fixture);
  await page.goto(`/reports?year=${year}`);
  await skipOnboarding(page);
  const origin = new URL(page.url()).origin;
  const tab = page.getByRole("button", { name: "Net Worth report tab", exact: true });
  const [response] = await Promise.all([
    page.waitForResponse((candidate) => {
      const url = new URL(candidate.url());
      return candidate.request().method() === "GET" && candidate.frame() === page.mainFrame() &&
        url.origin === origin && url.pathname === "/api/reports/net-worth" &&
        url.searchParams.get("from") === range.from && url.searchParams.get("to") === range.to &&
        url.searchParams.get("interval") === range.interval;
    }, { timeout: FIRST_PAINT_MS }),
    tab.click(),
  ]);
  await expect(tab).toHaveAttribute("aria-current", "page");
  expect(response.status()).toBe(200);
  expect(await response.request().headerValue("x-capital-subject")).toBe(fixture.userId);
  expect(await response.request().headerValue("x-capital-household")).toBe(fixture.householdId);
  const { success, data } = await response.json() as { success: boolean; data: ReportsNetWorthResponse };
  expect(success).toBe(true);
  expect(data.range).toEqual({ ...range, baseCurrency: "ZMW" });
  expect(data.historyCoverage).toBe("current_only");
  expect(data.latest.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(data.series).toEqual([{ id: "Net Worth", data: [{ x: data.latest.date, y: data.latest.netWorth }] }]);
  const values = page.getByRole("region", { name: "Net worth values", exact: true });
  await expect(values.getByText(/^No snapshots are available for this view\./)).toBeVisible();
  return { data, values };
}

test.describe("Reports", () => {
  test.describe.configure({ timeout: FIRST_PAINT_MS * 2 });

  test.beforeEach(async ({ page }) => {
    await signInAs(page, await householdWithActivity());
    await page.goto("/reports");
    // The onboarding dialog is modal: until it closes the page behind it, h1 included, is out of the accessibility tree.
    await skipOnboarding(page);
    await expect(page.getByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
  });

  test("loads the Annual Dashboard tab by default", async ({ page }) => {
    await expect(
      page.getByRole("heading", { name: "Reports", level: 1 }),
    ).toBeVisible();

    await expect(
      page.getByRole("button", { name: /annual dashboard report tab/i }),
    ).toHaveAttribute("aria-current", "page");

    // Real content rendered only by AnnualDashboard.
    await expect(
      page.getByRole("heading", { name: "Overview" }),
    ).toBeVisible();
  });

  test("switches to the Spending tab and shows the summary cards", async ({
    page,
  }) => {
    await page.getByRole("button", { name: /^spending report tab/i }).click();

    await expect(
      page.getByRole("button", { name: /^spending report tab/i }),
    ).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Total Income")).toBeVisible();
    await expect(page.getByText("Total Expenses")).toBeVisible();
    await expect(page.getByText("Savings Rate")).toBeVisible();
  });

  test("switches to the Net Worth tab and shows the summary cards", async ({
    page,
  }) => {
    await page.getByRole("button", { name: /net worth report tab/i }).click();

    await expect(
      page.getByRole("button", { name: /net worth report tab/i }),
    ).toHaveAttribute("aria-current", "page");
    await expect(page.getByText("Total Income")).toBeVisible();
    await expect(page.getByText("Total Net Income")).toBeVisible();
  });

  test("opens the Export options menu", async ({ page }) => {
    await page.getByRole("button", { name: "Export report options" }).click();

    await expect(
      page.getByRole("menuitem", { name: /export current view/i }),
    ).toBeVisible();
    await expect(
      page.getByRole("menuitem", { name: /view export history/i }),
    ).toBeVisible();
  });

  test("toggles the export history panel", async ({ page }) => {
    await page.getByRole("button", { name: "Export report options" }).click();
    await page.getByRole("menuitem", { name: /view export history/i }).click();

    await expect(
      page.getByRole("heading", { name: "Export history" }),
    ).toBeVisible();
  });

  test("opens the Customize menu and shows year/period settings", async ({
    page,
  }) => {
    await page
      .getByRole("button", { name: "Customize report settings" })
      .click();

    await expect(page.getByText("View Settings")).toBeVisible();
    await expect(page.getByText("Year:")).toBeVisible();
    await expect(page.getByText("Period:")).toBeVisible();
  });
});

test.describe("Reports current net worth with signed liabilities", () => {
  test.describe.configure({ timeout: FIRST_PAINT_MS * 2 });

  test("shows K770.00 when the stock has a price", async ({ page }) => {
    const { data, values } = await openNetWorth(page, await householdWithNetWorth("2.0000"));
    expect(data).toMatchObject({
      latest: { assets: zmw("1020.00"), liabilities: zmw("250.00"), netWorth: zmw("770.00") },
      incomplete: false,
      omittedValuations: [],
    });
    await expect(values.getByText(`Current valuation only as of ${data.latest.date}`, { exact: true })).toBeVisible();
    await expect(values.getByText("K770.00", { exact: true })).toBeVisible();
    await expect(values.getByRole("status")).toHaveCount(0);
  });

  test("shows K750.00 as partial and names the unpriced holdings", async ({ page }) => {
    const { data, values } = await openNetWorth(page, await householdWithNetWorth(null));
    expect(data).toMatchObject({
      latest: { assets: zmw("1000.00"), liabilities: zmw("250.00"), netWorth: zmw("750.00") },
      incomplete: true,
      omittedValuations: ["holdings"],
    });
    await expect(values.getByText(`Current valuation only (partial) as of ${data.latest.date}`, { exact: true })).toBeVisible();
    await expect(values.getByText("K750.00", { exact: true })).toBeVisible();
    const notice = values.getByRole("status");
    await expect(notice).toHaveText("Some investment holdings have no current value, so this total leaves them out.");
    await expect(notice).toBeVisible();
  });
});

async function waitForSignedReportPageRead<T>(
  page: Page, fixture: CompletionFixture, pathname: string, params: Record<string, string> = {},
): Promise<T> {
  const origin = new URL(page.url()).origin;
  const response = await page.waitForResponse(candidate => {
    const url = new URL(candidate.url());
    return candidate.request().method() === "GET" && url.origin === origin && url.pathname === pathname &&
      candidate.frame() === page.mainFrame() &&
      Object.entries(params).every(([key, value]) => url.searchParams.get(key) === value);
  }, { timeout: FIRST_PAINT_MS });
  expect(response.status()).toBe(200);
  expect(await response.request().headerValue("x-capital-subject")).toBe(fixture.userId);
  expect(await response.request().headerValue("x-capital-household")).toBe(fixture.householdId);
  const { success, data } = await response.json() as { success: boolean; data: T };
  expect(success).toBe(true);
  return data;
}

test("keeps partial current net worth and unavailable financial ratios explicit on the older annual dashboard", async ({ page }) => {
  test.setTimeout(FIRST_PAINT_MS * 2);
  const fixture = await householdWithNetWorth(null);
  const preferences: ReportWidgetPreferences = {
    coreWidgets: {},
    optionalWidgets: {
      netWorthComparison: { enabled: true, order: 0, chartType: "default" },
      financialRatios: { enabled: true, order: 1, chartType: "default" },
    },
    customCharts: [],
    hasCompletedWidgetSetup: true,
  };
  await withFixtureClient(async client => {
    const saved = await client.query(
      "UPDATE user_display_settings SET currency = $2, report_widget_preferences = $3::jsonb WHERE user_id = $1",
      [fixture.userId, "USD", JSON.stringify(preferences)],
    );
    expect(saved.rowCount).toBe(1);
  });
  await signInAs(page, fixture);

  const writes: string[] = [];
  const origin = new URL(page.url()).origin;
  page.on("request", request => {
    const url = new URL(request.url());
    const method = request.method();
    const isReportWritePath = url.pathname.startsWith("/api/reports/") || url.pathname === "/api/settings/report-widgets";
    if (url.origin === origin && isReportWritePath && ["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      writes.push(method + " " + url.pathname);
    }
  });

  const year = 2024;
  const range = { from: "2024-01-01", to: "2024-12-31" };
  const worthRange = { ...range, interval: "month" };
  const [worth, health] = await Promise.all([
    waitForSignedReportPageRead<ReportsNetWorthResponse>(page, fixture, "/api/reports/net-worth", worthRange),
    waitForSignedReportPageRead<ReportsFinancialRatiosResponse>(page, fixture, "/api/reports/ratios", range),
    page.goto("/reports?year=" + year),
  ]);
  const display = await page.request.get("/api/settings/display", {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(display.status()).toBe(200);
  expect(await display.json()).toMatchObject({
    success: true, data: { settings: { userId: fixture.userId, currency: "USD" } },
  });
  await expect(page.getByRole("button", { name: "Annual Dashboard report tab", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("dialog", { name: /welcome to your reports dashboard/i })).toHaveCount(0);

  expect(worth).toMatchObject({
    range: { ...worthRange, baseCurrency: "ZMW" },
    historyCoverage: "current_only",
    latest: { assets: zmw("1000.00"), liabilities: zmw("250.00"), netWorth: zmw("750.00") },
    incomplete: true,
    omittedValuations: ["holdings"],
  });
  expect(worth.latest.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  expect(worth.latest.date > range.to).toBe(true);
  expect(worth.series).toEqual([{ id: "Net Worth", data: [{ x: worth.latest.date, y: zmw("750.00") }] }]);
  const trend = page.getByRole("region", { name: "Net Worth Trend", exact: true });
  await expect(trend.getByText("Current valuation only (partial) as of " + worth.latest.date, { exact: true })).toBeVisible();
  await expect(trend.locator("time")).toHaveAttribute("datetime", worth.latest.date);
  await expect(trend.getByText("K750.00", { exact: true })).toBeVisible();
  await expect(trend.getByRole("status")).toHaveText("Some investment holdings have no current value, so this total leaves them out.");
  await expect(trend.getByText("No snapshots are available for this view.", { exact: true })).toBeVisible();
  await expect(trend.getByText("The current valuation falls outside the selected period.", { exact: true })).toBeVisible();
  await expect(trend.locator("[data-chart], .recharts-wrapper")).toHaveCount(0);

  expect(health.range).toEqual({ ...range, baseCurrency: "ZMW" });
  expect(health.ratios).toMatchObject({
    dti: { value: 0, monthlyIncome: zmw("0.00"), monthlyDebt: zmw("25.00") },
    emergencyFund: { months: 0, monthlyExpenses: zmw("0.00"), liquidAssets: zmw("1000.00") },
    burnRate: { months: 0, monthlyExpenses: zmw("0.00"), liquidAssets: zmw("1000.00") },
    liquidityRatio: { value: 3.33, currentLiabilities: zmw("300.00"), liquidAssets: zmw("1000.00"), status: "good" },
  });
  const financialHealth = page.getByRole("region", { name: "Financial Health", exact: true });
  for (const title of ["Debt-to-Income", "Emergency Fund", "Burn Rate"]) {
    const ratio = financialHealth.getByRole("group", { name: title, exact: true });
    await expect(ratio.getByText("Unavailable", { exact: true })).toBeVisible();
    await expect(ratio.getByRole("img", { name: /^(Good|Warning|Bad)$/ })).toHaveCount(0);
  }
  const liquidity = financialHealth.getByRole("group", { name: "Liquidity Ratio", exact: true });
  await expect(liquidity.getByText("3.3x", { exact: true })).toBeVisible();
  await expect(liquidity.getByRole("img", { name: "Good", exact: true })).toBeVisible();
  expect(writes).toEqual([]);
});

const ACTIVITY_YEAR = 2024;
const ACTIVITY_RANGE = { from: "2024-01-01", to: "2024-12-31" };
const RECEIVING_CARD = "Synthetic annual receiving credit card";
const EMERGENCY_GOAL = "Synthetic annual emergency goal";
const TRAVEL_GOAL = "Synthetic annual travel goal";

async function householdWithAnnualActivity() {
  const fixture = await createCompletionFixture();
  const { householdId, userId } = fixture;
  const checkingId = randomUUID();
  const cardId = randomUUID();
  const transferGroup = randomUUID();
  const emergencyId = randomUUID();
  const travelId = randomUUID();
  const originalId = randomUUID();
  const preferences: ReportWidgetPreferences = {
    coreWidgets: { summaryCards: { enabled: true, order: 0, chartType: "cards" } },
    optionalWidgets: {
      categoryBreakdown: { enabled: true, order: 0, chartType: "default" },
      savingsSubcategory: { enabled: true, order: 1, chartType: "default" },
      debtSubcategory: { enabled: true, order: 2, chartType: "default" },
    },
    customCharts: [],
    hasCompletedWidgetSetup: true,
  };

  await withFixtureClient(async client => {
    await client.query("BEGIN");
    try {
      const saved = await client.query(
        "UPDATE user_display_settings SET currency = 'USD', number_format = 'US', report_widget_preferences = $2::jsonb WHERE user_id = $1",
        [userId, JSON.stringify(preferences)],
      );
      expect(saved.rowCount).toBe(1);
      await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, is_asset, initial_balance, balance)
        VALUES ($1, $3, $4, 'Synthetic annual checking', 'checking', 'ZMW', true, 300.00, 1135.40),
               ($2, $3, $4, $5, 'credit', 'ZMW', false, 200.00, 235.15)`,
      [checkingId, cardId, householdId, userId, RECEIVING_CARD]);
      await client.query(`INSERT INTO transactions (household_id, owner_user_id, account_id, category_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $5, 'Synthetic annual salary', 1000.00, 'ZMW', 'income', '2024-02-12'),
               ($1, $2, $3, $6, 'Synthetic annual groceries', 125.20, 'ZMW', 'expense', '2024-02-12'),
               ($1, $2, $4, $6, 'Synthetic annual card purchase', 74.55, 'ZMW', 'expense', '2024-02-12')`,
      [householdId, userId, checkingId, cardId, fixture.incomeCategoryId, fixture.expenseCategoryId]);
      await client.query(`INSERT INTO transactions (household_id, owner_user_id, account_id, transfer_account_id, transfer_transaction_id,
        is_transfer_in, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, $5, false, 'Synthetic annual card repayment', 39.40, 'ZMW', 'transfer', '2024-02-13'),
               ($1, $2, $4, $3, $5, true, 'Synthetic annual card repayment', 39.40, 'ZMW', 'transfer', '2024-02-13')`,
      [householdId, userId, checkingId, cardId, transferGroup]);
      await client.query(`INSERT INTO goals (id, household_id, created_by, name, type, goal_type, currency, target_amount, current_amount, start_date)
        VALUES ($1, $3, $4, $5, 'save_up', 'other', 'ZMW', 1000.00, 125.75, '2023-12-01'),
               ($2, $3, $4, $6, 'save_up', 'other', 'ZMW', 1000.00, 0.00, '2023-12-01')`,
      [emergencyId, travelId, householdId, userId, EMERGENCY_GOAL, TRAVEL_GOAL]);
      await client.query(`INSERT INTO goal_contributions (id, goal_id, created_by, date, amount, applied_delta, kind, corrects_contribution_id)
        VALUES (DEFAULT, $1, $4, '2024-02-12', 125.75, 125.75, 'contribution', NULL),
               ($3, $2, $4, '2023-12-29', 90.25, 90.25, 'contribution', NULL),
               (DEFAULT, $2, $4, '2024-03-16', -90.25, -90.25, 'correction', $3)`,
      [emergencyId, travelId, originalId, userId]);
      await client.query(`INSERT INTO net_worth_snapshots (household_id, currency, date, total_assets, total_liabilities, net_worth)
        VALUES ($1, 'ZMW', '2023-12-31', 300.00, 200.00, 100.00),
               ($1, 'ZMW', '2024-12-31', 1135.40, 235.15, 900.25)`, [householdId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });

  return { fixture, cardId, emergencyId, travelId, preferences };
}

test("keeps goal contributions, net savings and debt repayments distinct on the signed annual dashboard", async ({ page }) => {
  test.setTimeout(FIRST_PAINT_MS * 2);
  const { fixture, cardId, emergencyId, travelId, preferences } = await householdWithAnnualActivity();
  await signInAs(page, fixture);

  const writes: string[] = [];
  const origin = new URL(page.url()).origin;
  page.on("request", request => {
    const url = new URL(request.url());
    const method = request.method();
    if (url.origin === origin && url.pathname.startsWith("/api/") && ["POST", "PUT", "PATCH", "DELETE"].includes(method)) {
      writes.push(method + " " + url.pathname);
    }
  });

  const [annual, savings, debt, displayPrefs] = await Promise.all([
    waitForSignedReportPageRead<ReportsAnnualResponse>(page, fixture, "/api/reports/annual", {
      year: String(ACTIVITY_YEAR), compareYear: String(ACTIVITY_YEAR - 1),
    }),
    waitForSignedReportPageRead<ReportsSubcategoryBreakdownResponse>(page, fixture, "/api/reports/spending/subcategory", {
      ...ACTIVITY_RANGE, type: "savingsContributions",
    }),
    waitForSignedReportPageRead<ReportsSubcategoryBreakdownResponse>(page, fixture, "/api/reports/spending/subcategory", {
      ...ACTIVITY_RANGE, type: "debt",
    }),
    waitForSignedReportPageRead<{ preferences: ReportWidgetPreferences }>(page, fixture, "/api/settings/report-widgets"),
    page.goto("/reports?year=" + ACTIVITY_YEAR),
  ]);
  expect(displayPrefs.preferences).toMatchObject(preferences);
  const display = await page.request.get("/api/settings/display", {
    headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
  });
  expect(display.status()).toBe(200);
  expect(await display.json()).toMatchObject({
    success: true, data: { settings: { userId: fixture.userId, currency: "USD", numberFormat: "US" } },
  });
  await expect(page.getByRole("button", { name: "Annual Dashboard report tab", exact: true })).toHaveAttribute("aria-current", "page");
  await expect(page.getByRole("dialog", { name: /welcome to your reports dashboard/i })).toHaveCount(0);

  expect(annual).toMatchObject({
    year: ACTIVITY_YEAR, compareYear: ACTIVITY_YEAR - 1, baseCurrency: "ZMW", monthsInRange: 12,
    totals: { income: zmw("1000.00"), expenses: zmw("199.75"), netSavings: zmw("800.25"), debtPaid: zmw("39.40") },
    netWorthInYear: { status: "recorded", asOf: ACTIVITY_RANGE.to, value: zmw("900.25") },
  });
  expect(annual.monthly.find(month => month.periodStart === "2024-02-01")).toMatchObject({
    income: zmw("1000.00"), expenses: zmw("199.75"), netSavings: zmw("800.25"), debtPaid: zmw("39.40"),
  });
  expect(savings).toMatchObject({
    range: { ...ACTIVITY_RANGE, currency: "ZMW" }, type: "savingsContributions", groupedBy: "goal", total: zmw("35.50"),
  });
  expect(savings.items.map(({ id, label, value }) => ({ id, label, value }))).toEqual([
    { id: emergencyId, label: EMERGENCY_GOAL, value: zmw("125.75") },
    { id: travelId, label: TRAVEL_GOAL, value: zmw("-90.25") },
  ]);
  expect(debt).toMatchObject({
    range: { ...ACTIVITY_RANGE, currency: "ZMW" }, type: "debt", groupedBy: "liabilityAccount", total: annual.totals.debtPaid,
  });
  expect(debt.items.map(({ id, label, value }) => ({ id, label, value }))).toEqual([
    { id: cardId, label: RECEIVING_CARD, value: zmw("39.40") },
  ]);

  for (const [title, amount] of [
    ["Total Income", "K1,000.00"], ["Total Expenses", "K199.75"],
    ["Net Savings", "K800.25"], ["Debt Paid", "K39.40"],
  ] as const) {
    const cardContent = page.getByText(title, { exact: true }).locator("..");
    await expect(cardContent.getByRole("heading", { name: amount, exact: true })).toBeVisible();
  }
  const savingsWidget = page.getByRole("region", { name: "Savings Contributions", exact: true });
  const list = savingsWidget.getByRole("list", { name: "Savings goals", exact: true });
  await expect(list.getByRole("listitem")).toHaveCount(2);
  await expect(list.getByRole("listitem").filter({ hasText: EMERGENCY_GOAL }).getByText(exactKwacha("125.75"))).toBeVisible();
  const correction = list.getByRole("listitem").filter({ hasText: TRAVEL_GOAL });
  await expect(correction.getByText(new RegExp("^-" + kwacha("90.25") + "$"))).toBeVisible();
  await expect(savingsWidget.getByText("Total contributions", { exact: true }).locator("..").locator("dd")).toHaveText(exactKwacha("35.50"));
  await expect(savingsWidget.getByText("Shortfall", { exact: true })).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Savings Breakdown", exact: true })).toHaveCount(0);
  await expect(page.getByRole("list", { name: "Savings goals", exact: true })).toHaveCount(1);
  const income = page.getByRole("region", { name: "Income Breakdown", exact: true });
  const expenses = page.getByRole("region", { name: "Expenses Breakdown", exact: true });
  await expect(income.getByText("Golden income", { exact: true })).toBeVisible();
  await expect(expenses.getByText("Golden expenses", { exact: true })).toBeVisible();

  const debtWidget = page.getByRole("region", { name: "Debt Repayments", exact: true });
  const accounts = debtWidget.getByRole("list", { name: "Liability accounts", exact: true });
  await expect(accounts.getByRole("listitem")).toHaveCount(1);
  await expect(accounts.getByRole("listitem").filter({ hasText: RECEIVING_CARD }).getByText(exactKwacha("39.40"))).toBeVisible();
  await expect(debtWidget.getByText("Total repayments", { exact: true }).locator("..").locator("dd")).toHaveText(exactKwacha("39.40"));
  expect(writes).toEqual([]);
});
