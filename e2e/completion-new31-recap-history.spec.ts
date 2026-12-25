import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "./protected-test";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { ledgerRequest } from "./utils/write-ledger";
import type { WeeklyRecapHistoryData } from "../shared/weekly-recap";

// NEW-31 / R16.3: a member opens past weeks from the dashboard's Weekly Recap
// dialog. The real server saves the weeks and decides what may still be shown;
// the browser only reads them.
const ownedOrigin = loadTestTarget().server?.origin;
if (!ownedOrigin) throw new Error("NEW-31 browser acceptance requires the protected owned server origin");
const HISTORY_PATH = "/api/weekly-recap/history";
const SPENT = "K12.50";
const ZERO = "K0.00";
const UNAVAILABLE = "Amount unavailable";

async function signIn(page: Page, fixture: CompletionFixture) {
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/");
}

/** The database's own copy of every saved week, to prove that browsing changes none of them. */
const savedWeeks = (fixture: CompletionFixture) => withFixtureClient(async client =>
  (await client.query<{ row: unknown }>(`SELECT to_jsonb(c) AS row FROM weekly_recap_period_captures c
    WHERE household_id = $1 ORDER BY period_start`, [fixture.householdId])).rows);

function weekLabel({ weekStart, weekEnd }: { weekStart: string; weekEnd: string }) {
  const day = (date: string) => new Date(`${date}T12:00:00Z`)
    .toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" });
  return `${day(weekStart)} - ${day(weekEnd)}`;
}

test("past weeks open from the dashboard with their saved amounts, and a withdrawn week is withheld", async ({ page }) => {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  await signIn(page, fixture);

  // Save two finished weeks: one with a K12.50 expense, one with a true zero.
  const history = await page.request.get(`${ownedOrigin}${HISTORY_PATH}`);
  expect(history.status()).toBe(200);
  const weeks = (await history.json()).data.history as WeeklyRecapHistoryData["history"];
  const [, spentWeek, zeroWeek] = weeks;
  await withFixtureClient(async client => {
    await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
      VALUES ($1, $2, $3, 'Synthetic recap account', 'checking', 'ZMW', 100, 100, false)`, [accountId, fixture.householdId, fixture.userId]);
    await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
      VALUES ($1, $2, $3, $4, 'Synthetic captured expense', 12.50, 'ZMW', 'expense', $5)`,
    [fixture.householdId, accountId, fixture.expenseCategoryId, fixture.userId, spentWeek.weekStart]);
  });
  const { csrfToken } = await (await page.request.get(`${ownedOrigin}/api/csrf-token`)).json();
  const setup = ledgerRequest(page.request);
  for (const { weekStart } of [spentWeek, zeroWeek]) {
    const reply = await setup.post(`${ownedOrigin}/api/weekly-recap/generate`, {
      headers: { "x-csrf-token": csrfToken, "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId },
      data: { weekOf: weekStart },
    });
    expect(reply.status()).toBe(200);
  }
  const saved = await savedWeeks(fixture);
  expect(saved).toHaveLength(2);

  // Neither a later edit nor another display currency may change a saved week.
  await withFixtureClient(async client => {
    await client.query("UPDATE transactions SET amount = 80.25 WHERE account_id = $1", [accountId]);
    await client.query("UPDATE user_display_settings SET currency = 'USD' WHERE user_id = $1", [fixture.userId]);
  });

  const recapRequests: string[] = [];
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (pathname.startsWith("/api/weekly-recap")) recapRequests.push(`${request.method()} ${pathname}`);
  });
  await page.goto("/");
  const opener = page.getByRole("button", { name: "View Insights", exact: true });
  await opener.click();
  const dialog = page.getByRole("dialog", { name: "Weekly Recap", exact: true });
  await expect(dialog.getByRole("button", { name: "Let's Dive In", exact: true })).toBeVisible();
  expect(recapRequests).not.toContain(`GET ${HISTORY_PATH}`);

  await dialog.getByRole("button", { name: "Recap history", exact: true }).press("Enter");
  await expect(dialog.getByText(SPENT, { exact: true })).toHaveCount(1);
  // This week has no spending, and one finished week was saved at zero. Weeks never saved say so.
  await expect(dialog.getByText(ZERO, { exact: true })).toHaveCount(2);
  await expect(dialog.getByText(UNAVAILABLE, { exact: true })).toHaveCount(weeks.length - 3);

  const week = dialog.getByRole("button", { name: weekLabel(spentWeek), exact: true });
  await week.press("Enter");
  await expect(week).toHaveAttribute("aria-expanded", "true");
  await expect(dialog.getByText("Week Details", { exact: true })).toBeVisible();
  await expect(dialog.getByText(SPENT, { exact: true })).toHaveCount(2);
  await dialog.getByRole("button", { name: "Close Details", exact: true }).press("Enter");
  await expect(week).toBeFocused();

  // Hiding the account's transactions withdraws only the week that used them.
  await dialog.getByRole("button", { name: "Back to this week", exact: true }).press("Enter");
  await expect(dialog.getByRole("button", { name: "Let's Dive In", exact: true })).toBeVisible();
  await withFixtureClient(client => client.query("UPDATE accounts SET hide_transactions = true WHERE id = $1", [accountId]));
  await dialog.getByRole("button", { name: "Recap history", exact: true }).press("Enter");
  await expect(dialog.getByText(UNAVAILABLE, { exact: true })).toHaveCount(weeks.length - 2);
  await expect(dialog.getByText(SPENT, { exact: true })).toHaveCount(0);
  await expect(dialog.getByText(ZERO, { exact: true })).toHaveCount(2);

  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(opener).toBeFocused();
  expect(recapRequests.filter(request => !request.startsWith("GET "))).toEqual([]);
  expect(await savedWeeks(fixture)).toEqual(saved);
});
