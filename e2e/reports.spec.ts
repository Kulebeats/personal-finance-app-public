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
 * and a holding. A new household has not finished widget setup, so the one-time "Welcome to Your
 * Reports Dashboard" onboarding dialog always opens; each test asserts it and
 * dismisses it the way a user would ("Skip for Now"). Nothing is optional: a
 * missing dialog, heading or card fails the test.
 *
 * Gated in `test:e2e:smoke` (QA-01). The annual dashboard is the heaviest
 * bundle in the app, so the first paint gets a long timeout rather than a
 * best-effort warm-up whose failure was ignored.
 */

import { randomUUID } from "node:crypto";
import type { MoneyDto } from "../shared/money";
import type { ReportsNetWorthResponse } from "../shared/reports";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";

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
