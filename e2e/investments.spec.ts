/**
 * Investments E2E (QA-01 rewrite).
 *
 * The previous version branched on whether the shared test account happened
 * to hold anything (`if (isEmpty) ... else ...`) and skipped the tab test
 * outright when it did not, so the populated page was never checked in CI.
 * Each test now builds its own state: an empty synthetic household for the
 * empty state and the add-holding dialog, and one with a known holding for
 * the holdings table and every tab's panel. Creating a holding through the dialog
 * is covered end to end by completion-r13-holding-delete.spec.ts.
 */
import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import type { PensionContribution, PensionHolding } from "../shared/schema";
import { signInAs } from "./utils/fixture-session";

interface Seeded { fixture: CompletionFixture; securityName: string; holdingId: string }

async function householdWithHolding(): Promise<Seeded> {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID(), securityId = randomUUID(), holdingId = randomUUID();
  // Unique to this household's seed: securities are shared across households,
  // so a fixed name could match another fixture's holding.
  const securityName = `Synthetic Copperbelt Shares ${securityId.slice(0, 8)}`;
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query("INSERT INTO accounts (id, household_id, name, type, currency) VALUES ($1, $2, 'Synthetic custody', 'checking', 'ZMW')",
        [accountId, fixture.householdId]);
      await client.query("INSERT INTO securities (id, symbol, name, type, currency, current_price) VALUES ($1, $2, $3, 'stock', 'ZMW', 12.5)",
        [securityId, `S${securityId.slice(0, 8)}`, securityName]);
      await client.query("INSERT INTO holdings (id, household_id, security_id, account_id, quantity, cost_basis) VALUES ($1, $2, $3, $4, 4, 40)",
        [holdingId, fixture.householdId, securityId, accountId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return { fixture, securityName, holdingId };
}

async function openInvestments(page: Page, fixture: CompletionFixture) {
  await signInAs(page, fixture);
  await page.goto("/investments");
  await expect(page).toHaveURL(/\/investments(?:[?#]|$)/);
  await expect(page.getByRole("heading", { name: "Investments", level: 1 })).toBeVisible({ timeout: 30_000 });
}

test.describe("Investments with no holdings", () => {
  test("shows the empty state and its call to action", async ({ page }) => {
    await openInvestments(page, await createCompletionFixture());
    await expect(page.getByRole("heading", { name: "No Holdings Yet" })).toBeVisible();
    await expect(page.getByRole("button", { name: /add your first holding/i })).toBeVisible();
  });

  test("opens the add-holding dialog at the security search step", async ({ page }) => {
    await openInvestments(page, await createCompletionFixture());
    // Waiting for the empty state first means the entry button is the settled
    // one; while the holdings query loads, a different "Add Holding" renders.
    await expect(page.getByRole("heading", { name: "No Holdings Yet" })).toBeVisible();
    await page.getByRole("button", { name: "Add Your First Holding", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: /add investment holding/i });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByPlaceholder(/search securities/i)).toBeVisible();
    await expect(dialog.getByRole("button", { name: /add new security/i })).toBeVisible();
  });
});

test.describe("Investments with a holding", () => {
  test("lists the holding in the holdings table", async ({ page }) => {
    const { fixture, securityName } = await householdWithHolding();
    await openInvestments(page, fixture);
    await expect(page.getByRole("tab", { name: "Holdings", selected: true })).toBeVisible();
    // Inside the Holdings table only: one body row, and its name cell is exactly the seeded security.
    const table = page.getByRole("table", { name: "Holdings", exact: true });
    const row = table.locator("tbody tr");
    await expect(row).toHaveCount(1);
    await expect(row.getByText(securityName, { exact: true })).toBeVisible();
    // Price, quantity and value in full, in kwacha (seed: 4 units at K12.50).
    const cells = row.locator("td");
    await expect(cells.nth(2)).toHaveText(/^K12\.50$/);
    await expect(cells.nth(3)).toHaveText(/^4$/);
    await expect(cells.nth(4)).toHaveText(/^K50\.00$/);
    await expect(page.getByRole("heading", { name: "No Holdings Yet" })).toHaveCount(0);
  });

  test("opens every investment tab and shows its panel for the held portfolio", async ({ page }) => {
    // Eight panels, each allowed 30 s to load: the test's own deadline covers them all.
    test.setTimeout(300_000);
    const { fixture, securityName, holdingId } = await householdWithHolding();
    await openInvestments(page, fixture);

    const holdings = await page.request.get("/api/investments/holdings?baseCurrency=ZMW", { maxRedirects: 0 });
    expect(holdings.status()).toBe(200);
    expect(await holdings.json()).toMatchObject({
      success: true, meta: { baseCurrency: "ZMW" },
      data: [expect.objectContaining({
        id: holdingId, security: expect.objectContaining({ name: securityName, type: "stock" }),
        currentValue: { amount: "50.00", currency: "ZMW" },
      })],
    });
    // Each tab's own panel content, read for a household that holds something
    // (NEW-25 covers the same tabs with no holdings). The panel is the one the
    // tab labels, so another tab's content cannot satisfy it.
    const panels: { tab: string; content: (panel: Locator) => Locator }[] = [
      { tab: "Performance", content: (panel) => panel.getByRole("heading", { name: "Portfolio Performance", exact: true }) },
      {
        tab: "Allocation",
        content: (panel) => panel.getByRole("heading", { name: "Asset Class Breakdown", exact: true }).locator("..")
          .filter({ has: page.getByText("Stocks", { exact: true }) })
          .filter({ has: page.getByText("100%", { exact: true }) })
          .getByText("K50.00", { exact: true }),
      },
      { tab: "Government (GRZ)", content: (panel) => panel.getByText("GRZ value held (ZMW)", { exact: true }) },
      // The open ZMW holding is attributed (FXAttributionService: base currency, rate 1),
      // so the panel shows its populated cards, not the "FX Impact Analysis" empty state.
      { tab: "FX Impact", content: (panel) => panel.getByText("Currency Exposure", { exact: true }) },
      { tab: "Tax Report", content: (panel) => panel.getByRole("heading", { name: /Investment Tax\s+Report/ }) },
      { tab: "Pension", content: (panel) => panel.getByText(/Total Pension\s+Assets/) },
      { tab: "Recurring", content: (panel) => panel.getByRole("heading", { name: "Recurring Investments", exact: true }) },
      { tab: "Holdings", content: (panel) => panel.getByRole("table", { name: "Holdings", exact: true }).getByText(securityName, { exact: true }) },
    ];
    for (const { tab, content } of panels) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await expect(page.getByRole("tab", { name: tab, exact: true, selected: true })).toBeVisible();
      const panel = page.getByRole("tabpanel", { name: tab, exact: true });
      await expect(content(panel)).toBeVisible({ timeout: 30_000 });
      await expect(panel.getByText("Portfolio valuation unavailable.", { exact: true })).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "No Holdings Yet" })).toHaveCount(0);
    }
  });
});

const PENSION_API = "/api/investments/pension";
const currencySymbol = { ZMW: "K", USD: "$" };
type PensionRow = Pick<PensionHolding, "id" | "accountId" | "providerName" | "pensionType" | "currentBalance"> & {
  currency: keyof typeof currencySymbol;
};
type ContributionRow = Pick<PensionContribution, "id" | "pensionHoldingId" | "date" |
  "employeeContribution" | "employerContribution" | "totalContribution">;

async function householdWithPensions() {
  const owner = await createCompletionFixture();
  const peerId = randomUUID();
  const peer = { ...owner, userId: peerId, email: `pension-peer-${peerId}@example.invalid` };
  const sharedZmw = { id: randomUUID(), accountId: null, providerName: "Synthetic local pension",
    pensionType: "social_security", currency: "ZMW", currentBalance: "410.25" } satisfies PensionRow;
  const sharedUsd = { id: randomUUID(), accountId: randomUUID(), providerName: "Synthetic shared overseas pension",
    pensionType: "employer", currency: "USD", currentBalance: "82.40" } satisfies PensionRow;
  const privateUsd = { id: randomUUID(), accountId: randomUUID(), providerName: "Synthetic private overseas pension",
    pensionType: "private", currency: "USD", currentBalance: "624.75" } satisfies PensionRow;
  const sharedContribution = { id: randomUUID(), pensionHoldingId: sharedUsd.id, date: "2025-03-12",
    employeeContribution: "11.35", employerContribution: "7.20", totalContribution: "18.55" } satisfies ContributionRow;
  const privateContribution = { id: randomUUID(), pensionHoldingId: privateUsd.id, date: "2025-06-17",
    employeeContribution: "54.25", employerContribution: "18.50", totalContribution: "72.75" } satisfies ContributionRow;

  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO users (id, username, email, password_hash, timezone, email_verified)
        SELECT $1, $2, $3, password_hash, timezone, true FROM users WHERE id = $4`,
      [peer.userId, `pension-peer-${peer.userId}`, peer.email, owner.userId]);
      await client.query("INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')",
        [owner.householdId, peer.userId]);
      await client.query("INSERT INTO user_display_settings (user_id) VALUES ($1)", [peer.userId]);
      await client.query(`INSERT INTO accounts (id, household_id, name, type, currency, is_private, owner_user_id)
        VALUES ($1, $3, 'Synthetic shared pension custody', 'checking', 'USD', false, NULL),
               ($2, $3, 'Synthetic private pension custody', 'checking', 'USD', true, $4)`,
      [sharedUsd.accountId, privateUsd.accountId, owner.householdId, owner.userId]);
      for (const row of [sharedZmw, sharedUsd, privateUsd]) {
        await client.query(`INSERT INTO pension_holdings (id, household_id, account_id, provider_name, pension_type, current_balance)
          VALUES ($1, $2, $3, $4, $5, $6)`,
        [row.id, owner.householdId, row.accountId, row.providerName, row.pensionType, row.currentBalance]);
      }
      for (const row of [sharedContribution, privateContribution]) {
        await client.query(`INSERT INTO pension_contributions
          (id, pension_holding_id, date, employee_contribution, employer_contribution, total_contribution)
          VALUES ($1, $2, $3, $4, $5, $6)`,
        [row.id, row.pensionHoldingId, row.date, row.employeeContribution, row.employerContribution, row.totalContribution]);
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  return { owner, peer, sharedZmw, sharedUsd, privateUsd, sharedContribution, privateContribution };
}

function pensionScope({ userId, householdId }: CompletionFixture) {
  return { "x-capital-subject": userId, "x-capital-household": householdId };
}

async function openPension(page: Page, viewer: CompletionFixture, visibleRows: PensionRow[], totals: string[]) {
  await openInvestments(page, viewer);
  const endpoint = new URL(PENSION_API, page.url()).href;
  const [response] = await Promise.all([
    page.waitForResponse((res) => res.url() === endpoint && res.request().method() === "GET"),
    page.getByRole("tab", { name: "Pension", exact: true }).click(),
  ]);
  expect(response.status()).toBe(200);
  expect(response.request().headers()).toMatchObject(pensionScope(viewer));
  const body = await response.json();
  expect(body).toMatchObject({ success: true, data: expect.arrayContaining(visibleRows.map((row) => expect.objectContaining(row))) });
  expect(body.data).toHaveLength(visibleRows.length);

  await expect(page.getByRole("tab", { name: "Pension", exact: true, selected: true })).toBeVisible();
  const panel = page.getByRole("tabpanel", { name: "Pension", exact: true });
  // Each card's content follows its title's header. Keep equal row and total amounts in their own cards.
  const cardContent = (title: string) => panel.getByText(title, { exact: true }).locator("xpath=../following-sibling::div[1]");
  const totalCard = cardContent("Total Pension Assets");
  await expect(totalCard.locator(":scope > div")).toHaveCount(totals.length);
  for (const amount of totals) await expect(totalCard.getByText(amount, { exact: true })).toBeVisible();
  await expect(cardContent("Providers").getByText(String(visibleRows.length), { exact: true })).toBeVisible();

  const list = cardContent("Your Pensions");
  const buttonFor = (row: PensionRow) => list.getByRole("button").filter({
    has: page.getByText(row.providerName, { exact: true }),
  });
  await expect(list.getByRole("button")).toHaveCount(visibleRows.length);
  for (const row of visibleRows) {
    await expect(buttonFor(row).getByText(`${currencySymbol[row.currency]}${row.currentBalance}`, { exact: true })).toBeVisible();
  }
  return { panel, buttonFor };
}

const contributionPath = (holdingId: string) => `${PENSION_API}/${holdingId}/contributions`;

async function expectContribution(page: Page, viewer: CompletionFixture, view: Awaited<ReturnType<typeof openPension>>,
  emptyHolding: PensionRow, target: PensionRow, contribution: ContributionRow) {
  const { panel, buttonFor } = view;
  // The server does not order holdings. Select the named empty holding before proving a keyboard change.
  const startingButton = buttonFor(emptyHolding);
  await startingButton.click();
  await expect(startingButton).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByText("No contribution history available", { exact: true })).toBeVisible();

  const targetButton = buttonFor(target);
  await expect(targetButton).toHaveAttribute("aria-pressed", "false");
  await targetButton.focus();
  await expect(targetButton).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(startingButton).toHaveAttribute("aria-pressed", "false");
  await expect(targetButton).toHaveAttribute("aria-pressed", "true");
  await expect(panel.getByText(`${target.providerName}, in ${target.currency}`, { exact: true })).toBeVisible();

  const response = await page.request.get(contributionPath(target.id), { headers: pensionScope(viewer), maxRedirects: 0 });
  expect(response.status()).toBe(200);
  expect(await response.json()).toMatchObject({ success: true, data: [contribution] });

  const chart = panel.locator(".recharts-wrapper");
  const bars = chart.locator(".recharts-bar-rectangle > .recharts-rectangle");
  await expect(bars).toHaveCount(2);
  await bars.first().hover();
  const tooltip = chart.locator(".recharts-tooltip-wrapper");
  await expect(tooltip.getByText(contribution.date, { exact: true })).toBeVisible();
  for (const [label, amount] of [["Employee", contribution.employeeContribution], ["Employer", contribution.employerContribution]]) {
    const value = tooltip.locator(".recharts-tooltip-item").filter({ has: page.getByText(label, { exact: true }) })
      .locator(".recharts-tooltip-item-value");
    await expect(value).toBeVisible();
    await expect(value).toHaveText(`${currencySymbol[target.currency]}${amount}`);
  }
}

test("Pension shows each member's native totals and reads the keyboard-selected contribution history", async ({ page, browser }) => {
  test.setTimeout(120_000);
  const { owner, peer, sharedZmw, sharedUsd, privateUsd, sharedContribution, privateContribution } = await householdWithPensions();
  const ownerView = await openPension(page, owner, [sharedZmw, sharedUsd, privateUsd], ["K410.25", "$707.15"]);
  await expectContribution(page, owner, ownerView, sharedZmw, privateUsd, privateContribution);

  const peerContext = await browser.newContext({ baseURL: test.info().project.use.baseURL, viewport: page.viewportSize() });
  try {
    const peerPage = await peerContext.newPage();
    const peerView = await openPension(peerPage, peer, [sharedZmw, sharedUsd], ["K410.25", "$82.40"]);
    await expect(peerView.panel.getByText(privateUsd.providerName, { exact: true })).toHaveCount(0);
    await expectContribution(peerPage, peer, peerView, sharedZmw, sharedUsd, sharedContribution);

    const denied = await peerPage.request.get(contributionPath(privateUsd.id), { headers: pensionScope(peer), maxRedirects: 0 });
    expect(denied.status()).toBe(404);
    const body = await denied.json();
    expect(body).toMatchObject({ success: false, error: { code: "NOT_FOUND" } });
    expect(body).not.toHaveProperty("data");
  } finally {
    await peerContext.close();
  }
});
