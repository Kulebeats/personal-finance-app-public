/**
 * FIN-18: the annual dashboard's trends chart shows each month under its own
 * name with its own values, and a quarter is the exact sum of its months.
 *
 * The defect parsed a formatted month label ("Jan 2024") as ISO, so the chart
 * showed "Invalid Date" and grouped values were lost. Here two months are
 * seeded with distinct amounts, the API the chart reads is read back, and the
 * chart's tooltips must match both the seed and the API, month by month and
 * for the quarter.
 */
import { randomUUID } from "node:crypto";
import type { Locator, Page } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import type { ReportsAnnualResponse } from "../shared/reports";
import { test, expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { exactKwacha } from "./utils/observe";
import { moneyValue, sameValue, valueText } from "./utils/money-value";

const YEAR = 2024;
const VIEWER_CURRENCY = "USD";
/** Distinct amounts, so a value shown under the wrong month cannot pass. */
const MONTHS = [
  { label: "Jan", periodStart: "2024-01-01", date: "2024-01-12", income: "2130.45", expenses: "120.50", shownIncome: "2,130.45" },
  { label: "Feb", periodStart: "2024-02-01", date: "2024-02-13", income: "3270.16", expenses: "310.25", shownIncome: "3,270.16" },
] as const;
const Q1 = { label: "Q1", income: "5400.61", expenses: "430.75", shownIncome: "5,400.61" };

type AnnualMonth = ReportsAnnualResponse["monthly"][number];

async function seedTwoMonths(householdId: string, userId: string): Promise<void> {
  const accountId = randomUUID();
  await withFixtureClient(async (client) => {
    const display = await client.query("UPDATE user_display_settings SET currency = $1 WHERE user_id = $2",
      [VIEWER_CURRENCY, userId]);
    expect(display.rowCount).toBe(1);
    await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, balance, currency, is_private)
      VALUES ($1, $2, $3, 'Synthetic chart account', 'checking', 1000, 'ZMW', false)`, [accountId, householdId, userId]);
    for (const month of MONTHS) {
      await client.query(`INSERT INTO transactions (household_id, account_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, 'Synthetic chart income', $4, 'ZMW', 'income', $6),
               ($1, $2, $3, 'Synthetic chart expense', $5, 'ZMW', 'expense', $6)`,
      [householdId, accountId, userId, month.income, month.expenses, month.date]);
    }
  });
}

function expectMoney(value: unknown, amount: string): void {
  const text = valueText(value);
  expect(text !== undefined && sameValue(text, moneyValue(amount, "ZMW")), `${JSON.stringify(value)} is not ${amount} ZMW`).toBe(true);
}

/** Hovers the bucket's income bar and checks the tooltip names it and shows its values. */
async function expectTooltip(chart: Locator, index: number, bucket: { label: string; shownIncome: string; expenses: string }): Promise<void> {
  const incomeBars = chart.locator(".recharts-bar").first().locator(".recharts-bar-rectangle > .recharts-rectangle");
  await incomeBars.nth(index).hover();
  const tip = chart.locator(".recharts-tooltip-wrapper");
  await expect(tip.getByText(bucket.label, { exact: true })).toBeVisible();
  await expect(tip.getByText(exactKwacha(bucket.shownIncome))).toBeVisible();
  await expect(tip.getByText(exactKwacha(bucket.expenses))).toBeVisible();
}

async function openReports(page: Page): Promise<AnnualMonth[]> {
  const annual = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/reports/annual" && url.searchParams.get("year") === String(YEAR);
  });
  await page.goto(`/reports?year=${YEAR}`);
  const onboarding = page.getByRole("dialog", { name: /welcome to your reports dashboard/i });
  await onboarding.getByRole("button", { name: /quick overview/i }).click();
  await onboarding.getByRole("button", { name: "Save & Continue", exact: true }).click();
  await expect(onboarding).toBeHidden();
  const response = await annual;
  expect(response.status()).toBe(200);
  const body = await response.json() as { success: boolean; data: ReportsAnnualResponse };
  expect(body).toMatchObject({ success: true, data: { year: YEAR, baseCurrency: "ZMW" } });
  return body.data.monthly;
}

test("the trends chart shows each seeded month, and the quarter, as the annual API reports them", async ({ page }) => {
  const fixture = await createCompletionFixture();
  await seedTwoMonths(fixture.householdId, fixture.userId);
  await signInAs(page, fixture);
  const monthly = await openReports(page);
  const display = await page.request.get("/api/settings/display",
    { headers: { "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId } });
  expect(display.status()).toBe(200);
  expect(await display.json()).toMatchObject({ success: true, data: { settings: { userId: fixture.userId, currency: VIEWER_CURRENCY } } });

  // API read-back: each seeded month sits at its own ISO period with its own values.
  for (const month of MONTHS) {
    const row = monthly.find((candidate) => candidate.periodStart === month.periodStart);
    expect(row, `no ${month.periodStart} row in /api/reports/annual`).toBeDefined();
    expectMoney(row?.income, month.income);
    expectMoney(row?.expenses, month.expenses);
  }
  // Every month of the year is a bucket, so the zero check below cannot pass on an empty list.
  expect(monthly.map((row) => row.periodStart)).toHaveLength(12);
  const laterMonths = monthly.filter((row) => row.periodStart > MONTHS[1].periodStart);
  expect(laterMonths).toHaveLength(10);
  expect(laterMonths.every((row) =>
    sameValue(valueText(row.income) ?? "", moneyValue("0", "ZMW")) && sameValue(valueText(row.expenses) ?? "", moneyValue("0", "ZMW")))).toBe(true);

  const monthlyWidget = page.getByRole("region", { name: "Monthly Trends", exact: true });
  const monthlyChart = monthlyWidget.locator("[data-chart]");
  for (const [index, month] of MONTHS.entries()) await expectTooltip(monthlyChart, index, month);
  await expect(monthlyWidget).not.toContainText("Invalid Date");

  // Grouped: Q1 is exactly Jan + Feb.
  // The period is chosen in the header's "Customize report settings" menu, under "Period:".
  await page.getByRole("button", { name: "Customize report settings", exact: true }).click();
  await page.getByRole("menuitem", { name: /^Period:/ }).click();
  await page.getByRole("menuitemradio", { name: "Quarterly", exact: true }).click();
  const quarterlyWidget = page.getByRole("region", { name: "Quarterly Trends", exact: true });
  await expectTooltip(quarterlyWidget.locator("[data-chart]"), 0, Q1);
  await expect(quarterlyWidget).not.toContainText("Invalid Date");
});
