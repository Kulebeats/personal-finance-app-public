/**
 * R18 control inventory (NEW-37, AH-13 remainder; FINAL_COMPLETION_SPEC.md R18:
 * "a control inventory test that every primary-page control has an observable
 * result").
 *
 * The inventory is enumerated, not trusted: on each of the eight primary pages
 * (Dashboard, Accounts, Transactions, Budget, Goals, Investments, Reports,
 * Settings) the spec reads every visible button, link, tab, combobox, radio
 * and textbox in the page content (`main`), less the parts excluded below by
 * selector with a reason (the top bar, which the app-shell inventory reads
 * with the sidebar; the settings section form; the dashboard's drag wrappers).
 * Each control must be either
 * - declared below with a check that clicks it and sees its result (a named
 *   dialog, menu, listbox or popover opens; the URL changes; a state attribute
 *   flips; its name or the page heading changes), or
 * - excluded with the reason it is not clicked here.
 * Anything else is a failure, and so is a required control the page no longer
 * shows, before the checks or after them (utils/control-inventory.ts). Only
 * the default view is enumerated: a tab's checks select it, but the content of
 * a tab other than the default one is not inventoried here.
 *
 * Desktop width (chromium project). The household gets one account and one
 * expense through SQL; nothing here writes financial data. The two CSV export
 * buttons are excluded here because their result is a file; the downloads are
 * read back in completion-new37-browser.spec.ts. axe-core is not part of this
 * spec (it needs a package download).
 */
import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "./protected-test";
import type { Locator, Request } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { checkInventory, type Control, type Inventory, type Role } from "./utils/control-inventory";

const DESKTOP = { width: 1280, height: 800 };
const PAGE_READY_MS = 30_000;
const EXPENSE_NAME = "Synthetic inventory expense";
/** The page content: everything a primary page renders, plus the top bar (excluded below). */
const MAIN = "main#main-content";
const TOP_BAR = { selector: "header:has([aria-label='Open profile menu'])", reason: "the top bar; the app-shell inventory checks it" };
type Check = Control["check"];

async function householdWithAnExpense(): Promise<CompletionFixture> {
  const fixture = await createCompletionFixture();
  const accountId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private)
        VALUES ($1, $2, 'Synthetic inventory account', 'checking', 500, 'ZMW', false)`, [accountId, fixture.householdId]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, $5, 25.00, 'ZMW', 'expense', current_date)`,
      [fixture.householdId, accountId, fixture.expenseCategoryId, fixture.userId, EXPENSE_NAME]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return fixture;
}

const control = (role: Role, name: string | RegExp, check: Check, extra: Partial<Control> = {}): Control =>
  ({ role, name, check, ...extra });

/**
 * Presses Escape once the open `layer` (a Radix dialog, menu or select) holds
 * focus. Radix adds a layer's Escape listener in the same effect pass that
 * moves focus into it, and a layer that renders after a lazy load is painted
 * before those effects run: an Escape pressed as soon as it is visible can
 * reach no listener and leave it open.
 */
async function escapeFrom(page: Page, layer: Locator): Promise<void> {
  await expect.poll(() => layer.evaluate((element) => element.contains(document.activeElement)), {
    message: "the opened layer has taken focus",
  }).toBe(true);
  // A modal Radix layer ignores Escape until the render after it takes focus. That render
  // also sets its own pointer-events, while the page behind it has them off.
  await expect.poll(() => layer.evaluate((element) => document.body.style.pointerEvents !== "none" ||
    element.closest<HTMLElement>('[style*="pointer-events: auto"]') !== null), {
    message: "the opened layer listens for Escape",
  }).toBe(true);
  await page.keyboard.press("Escape");
}

/** The control opens the dialog `dialogName`; Escape closes it. */
const opensDialog = (dialogName: string | RegExp): Check => async (page, target) => {
  await target.click();
  const dialog = page.getByRole("dialog", { name: dialogName, exact: typeof dialogName === "string" });
  await expect(dialog).toBeVisible();
  await escapeFrom(page, dialog);
  await expect(dialog).toBeHidden();
};

/** The control opens a menu holding `item`; Escape closes it. */
const opensMenu = (item: string): Check => async (page, target) => {
  await target.click();
  const menu = page.getByRole("menu");
  await expect(menu.getByRole("menuitem", { name: item, exact: true })).toBeVisible();
  await escapeFrom(page, menu);
  await expect(menu).toHaveCount(0);
};

/** The control opens a listbox (a select); Escape closes it. */
const opensListbox = (option?: string): Check => async (page, target) => {
  await target.click();
  const listbox = page.getByRole("listbox");
  await expect(option ? listbox.getByRole("option", { name: option, exact: true }) : listbox).toBeVisible();
  await escapeFrom(page, listbox);
  await expect(listbox).toHaveCount(0);
};

/**
 * The control's aria-expanded flips to true on click and back on Escape (a popover or menu).
 * Radix sets aria-expanded in the render commit, before the layer's Escape listener and
 * focus move run in later effects, so the Escape waits for focus inside the layer the
 * trigger's aria-controls names, as escapeFrom does for dialogs, menus and selects.
 */
const expands: Check = async (page, target) => {
  await target.click();
  await expect(target).toHaveAttribute("aria-expanded", "true");
  const layerId = await target.getAttribute("aria-controls");
  expect(layerId, "the expanded control names the layer it opened (aria-controls)").toBeTruthy();
  await escapeFrom(page, page.locator(`[id="${layerId}"]`));
  await expect(target).toHaveAttribute("aria-expanded", "false");
};

/** Clicking the control sets `attribute` on it to `value`. */
const sets = (attribute: string, value = "true"): Check => async (_page, target) => {
  await expect(target).not.toHaveAttribute(attribute, value);
  await target.click();
  await expect(target).toHaveAttribute(attribute, value);
};

/** The toggle's accessible name becomes `after`; clicking again restores it. */
const renames = (before: string, after: string): Check => async (_page, target, scope) => {
  await target.click();
  const renamed = scope.getByRole("button", { name: after, exact: true });
  await expect(renamed).toBeVisible();
  await renamed.click();
  await expect(scope.getByRole("button", { name: before, exact: true })).toBeVisible();
};

/** Clicking the control changes the page's h1 (optionally to a shape). */
const changesHeading = (matches?: RegExp): Check => async (page, target) => {
  const heading = page.getByRole("heading", { level: 1 });
  const before = (await heading.textContent())?.trim() ?? "";
  await target.click();
  await expect(heading).not.toHaveText(before);
  if (matches) await expect(heading).toHaveText(matches);
};

/** The control navigates to `path`, then the browser goes back. A link to the current page is marked current instead. */
const navigates = (path: string): Check => async (page, target) => {
  const from = new URL(page.url()).pathname;
  if (from === path) {
    await expect(target).toHaveAttribute("aria-current", "page");
    return;
  }
  await target.click();
  await expect.poll(() => new URL(page.url()).pathname).toBe(path);
  await page.goBack();
  await expect.poll(() => new URL(page.url()).pathname).toBe(from);
};
const link = (name: string | RegExp, path: string, extra: Partial<Control> = {}) =>
  control("link", name, navigates(path), { leavesPage: true, ...extra });

/** The control fires a GET under `pathPrefix` (a refetch). */
const refetches = (pathPrefix: string): Check => async (page, target) => {
  const refetch = page.waitForRequest((request) =>
    request.method() === "GET" && new URL(request.url()).pathname.startsWith(pathPrefix));
  await target.click();
  await refetch;
};

/** A toggle whose name starts `before`, becomes `after` on click, and is restored by a second click. */
const flipsName = (role: Role, before: RegExp, after: RegExp): Check => async (_page, target, scope) => {
  await target.click();
  const flipped = scope.getByRole(role, { name: after });
  await expect(flipped).toBeVisible();
  await flipped.click();
  await expect(scope.getByRole(role, { name: before })).toBeVisible();
};

const button = (page: Page, name: string) => page.getByRole("button", { name, exact: true });

const SIDEBAR_LINKS: [name: string, path: string][] = [
  ["Dashboard", "/"], ["Accounts", "/accounts"], ["Transactions", "/transactions"], ["Receipts", "/receipts"],
  ["Cash Flow", "/cash-flow"], ["Budget", "/budget"], ["Recurring", "/recurring"], ["Goals", "/goals"],
  ["Investments", "/investments"], ["Advice", "/advice"], ["Settings", "/profile"],
  // Last: a new household's Reports page opens its one-time setup dialog.
  ["Reports", "/reports"],
];

const SHELL: Inventory = {
  scope: "header:has([aria-label='Open profile menu']), aside:has(nav[aria-label='Application navigation'])",
  controls: [
    control("button", "Open command palette", async (page, target) => {
      await target.click();
      const search = page.getByRole("dialog").getByPlaceholder("Search or type a command...");
      await expect(search).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(search).toBeHidden();
    }),
    control("button", "Toggle theme", opensMenu("Light")),
    control("button", /^Notifications( \(\d+ unread\))?$/, async (page, target) => {
      await target.click();
      await expect(page.getByRole("menu", { name: "Notifications", exact: true })).toBeVisible();
      await target.click();
      await expect(page.getByRole("menu", { name: "Notifications", exact: true })).toHaveCount(0);
    }),
    control("button", "Open profile menu", async (page, target) => {
      await target.click();
      await expect(target).toHaveAttribute("aria-expanded", "true");
      await expect(button(page, "Sign out")).toBeVisible();
      await target.click();
      await expect(target).toHaveAttribute("aria-expanded", "false");
    }),
    control("button", "Collapse sidebar", async (_page, target, scope) => {
      await target.click();
      const expand = scope.getByRole("button", { name: "Expand sidebar", exact: true });
      await expect(expand).toBeVisible();
      await expand.click();
      await expect(scope.getByRole("button", { name: "Collapse sidebar", exact: true })).toBeVisible();
    }),
    link(/^Profile: /, "/profile"),
    ...SIDEBAR_LINKS.map(([name, path]) => link(name, path)),
  ],
};

const INVESTMENT_TABS = ["Performance", "Allocation", "Government (GRZ)", "FX Impact", "Tax Report", "Pension", "Recurring", "Holdings"];
const REPORT_TABS = ["Cash Flow", "Spending", "Merchants", "Income", "Net Worth", "Savings", "Annual Dashboard"];
const SETTINGS_SECTIONS: [label: string, slug: string][] = [
  ["Display", "display"], ["Notifications", "notifications"], ["Security", "security"], ["Household", "household"],
  ["Members", "members"], ["Preferences", "preferences"], ["Organization", "organization"], ["Merchants", "merchants"],
  ["Weekly Recap", "weekly-recap"], ["Profile", "profile"],
];

interface PrimaryPage { path: string; ready: (page: Page) => Promise<void>; inventory: Inventory }

const dashboardReady = async (page: Page) => {
  await expect(page.getByRole("heading", { name: "Dashboard", level: 1 })).toBeVisible({ timeout: PAGE_READY_MS });
  // Customize waits for the widget layout to load.
  await expect(button(page, "Customize")).toBeEnabled({ timeout: PAGE_READY_MS });
};

const PRIMARY_PAGES: PrimaryPage[] = [
  { path: "/", ready: dashboardReady, inventory: {
    scope: MAIN,
    excludedRegions: [TOP_BAR],
    excludedElements: [{ selector: "[aria-roledescription='sortable']",
      reason: "each widget's dnd-kit drag wrapper (role=button, named by its whole widget); the controls inside it are enumerated" }],
    controls: [
      control("button", "Add Account", opensDialog("Add Account")),
      control("button", "Customize", opensDialog("Customize dashboard")),
      control("button", "View Insights", opensDialog("Weekly Recap")),
      control("combobox", "Budget period", opensListbox()),
      control("combobox", "Spending period", opensListbox()),
      control("combobox", "Compare with", opensListbox()),
      link("All transactions", "/transactions"),
      link("View All", "/transactions"),
      control("button", "View All", navigates("/recurring"), { leavesPage: true }),
      link("View all accounts", "/accounts"),
      link("View Budget", "/budget", { optional: true }),
      link("View budgets", "/budget", { optional: true }),
      link("View all", "/goals", { optional: true }),
      link("Create your first goal", "/goals", { optional: true }),
      link("Start Investing", "/investments", { optional: true }),
      control("button", "Refresh data", refetches("/api/"), { optional: true }),
    ],
    excluded: [
      { role: "button", name: new RegExp(EXPENSE_NAME), reason: "a transaction row; it opens that transaction (transaction specs)" },
      { role: "button", name: /^View .+ account details$/, reason: "an account row; it opens that account (accounts specs)" },
      { role: "button", name: /^View recurring rule for /, reason: "a bill row; it opens that rule (recurring specs)" },
    ],
  } },
  { path: "/accounts", ready: async (page) => {
    await expect(button(page, "Add a new account")).toBeVisible({ timeout: PAGE_READY_MS });
  }, inventory: { scope: MAIN, excludedRegions: [TOP_BAR], controls: [
    control("combobox", "Filter accounts by owner", opensListbox("Shared Only")),
    control("button", "Refresh all account balances", async (page, target) => {
      const refetch = page.waitForRequest((request) =>
        request.method() === "GET" && new URL(request.url()).pathname.startsWith("/api/accounts"));
      await target.click();
      await refetch;
    }),
    control("button", "Add a new account", opensDialog("Add Account")),
    control("button", "Reset Filter to All", async (page, target) => {
      const owner = page.getByRole("combobox", { name: "Filter accounts by owner", exact: true });
      await owner.click();
      await page.getByRole("option", { name: "Shared Only", exact: true }).click();
      await expect(owner).toHaveText(/Shared Only/);
      await target.click();
      await expect(owner).not.toHaveText(/Shared Only/);
    }),
    control("button", "1 month", opensMenu("3 months")),
    control("radio", "Percent", sets("aria-checked")),
    control("radio", "Totals", sets("aria-checked")),
  ], excluded: [
    { role: "button", name: "Download CSV export", reason: "its result is a file; completion-new37-browser.spec.ts reads the download back" },
    // The row's name starts with its avatar initial ("SSynthetic inventory accountManual • …").
    { role: "link", name: /Synthetic inventory account/, reason: "an account row; it opens that account (accounts specs)" },
  ] } },
  { path: "/transactions", ready: async (page) => {
    await expect(page.getByRole("heading", { name: "Transactions", level: 1 })).toBeVisible({ timeout: PAGE_READY_MS });
  }, inventory: { scope: MAIN, excludedRegions: [TOP_BAR], controls: [
    control("textbox", "Search transactions", async (_page, target, scope) => {
      await target.fill("no such transaction");
      const clear = scope.getByRole("button", { name: "Clear search", exact: true });
      await clear.click();
      await expect(target).toHaveValue("");
      await expect(clear).toHaveCount(0);
    }),
    control("button", /^Date/, expands),
    control("button", /^Filters/, async (page, target) => {
      await target.click();
      await expect(page.getByRole("tablist", { name: "Filter categories", exact: true })).toBeVisible();
      const layerId = await target.getAttribute("aria-controls");
      expect(layerId, "the expanded control names the layer it opened (aria-controls)").toBeTruthy();
      await escapeFrom(page, page.locator(`[id="${layerId}"]`));
      await expect(page.getByRole("tablist", { name: "Filter categories", exact: true })).toHaveCount(0);
    }),
    control("button", "Filter presets", expands),
    control("button", "Select transactions", renames("Select transactions", "Done selecting transactions")),
    control("button", "Import", opensDialog("Import transactions")),
    control("button", "Add Transaction", opensDialog("Add Transaction")),
    control("button", "Group transactions by date", renames("Group transactions by date", "Switch to flat list view")),
    // The summary panel cycles three views; the second one alone offers "Download CSV".
    control("button", "Next summary view", async (_page, target, scope) => {
      const download = scope.getByRole("button", { name: "Download CSV", exact: true });
      await expect(download).toHaveCount(0);
      await target.click();
      await expect(download).toBeVisible();
      await scope.getByRole("button", { name: "Previous summary view", exact: true }).click();
      await expect(download).toHaveCount(0);
    }),
    control("button", "Previous summary view", async (_page, target, scope) => {
      const download = scope.getByRole("button", { name: "Download CSV", exact: true });
      await scope.getByRole("button", { name: "Next summary view", exact: true }).click();
      await expect(download).toBeVisible();
      await target.click();
      await expect(download).toHaveCount(0);
    }),
    // Last: it hides the summary panel (and restores it).
    control("button", "Hide summary panel", renames("Hide summary panel", "Show summary panel")),
  ], excluded: [
    { role: "button", name: "Export", reason: "its result is a file; completion-new37-browser.spec.ts reads the download back" },
    { role: "button", name: new RegExp(`^View ${EXPENSE_NAME}, `), reason: "a transaction row; it opens that transaction (transaction specs)" },
  ] } },
  { path: "/budget", ready: async (page) => {
    await expect(button(page, "Settings")).toBeVisible({ timeout: PAGE_READY_MS });
  }, inventory: { scope: MAIN, excludedRegions: [TOP_BAR], controls: [
    control("button", "Forecast", sets("aria-pressed")),
    control("button", "Budget", sets("aria-pressed")),
    control("button", "Previous month", changesHeading()),
    control("button", "Next month", changesHeading()),
    control("button", "Today", async (page, target, scope) => {
      const heading = page.getByRole("heading", { level: 1 });
      const today = (await heading.textContent())?.trim() ?? "";
      await scope.getByRole("button", { name: "Previous month", exact: true }).click();
      await expect(heading).not.toHaveText(today);
      await target.click();
      await expect(heading).toHaveText(today);
    }),
    control("button", "Yearly", changesHeading(/^\d{4}$/)),
    control("button", "Monthly", changesHeading(/^[A-Z][a-z]+ \d{4}$/)),
    control("button", "Settings", opensDialog("Budget Settings")),
    control("button", "View income tab", sets("aria-current", "page")),
    control("button", "View expenses tab", sets("aria-current", "page")),
    control("button", "View summary tab", sets("aria-current", "page")),
    control("button", /^.+ budget group, expanded$/, async (_page, target, scope) => {
      const label = (await target.getAttribute("aria-label")) ?? "";
      const group = label.replace(/, expanded$/, "");
      await target.click();
      const collapsed = scope.getByRole("button", { name: `${group}, collapsed`, exact: true });
      await expect(collapsed).toHaveAttribute("aria-expanded", "false");
      await collapsed.click();
      await expect(scope.getByRole("button", { name: label, exact: true })).toHaveAttribute("aria-expanded", "true");
    }),
    control("button", /^Show \d+ unbudgeted$/, flipsName("button", /^Show \d+ unbudgeted$/, /^Hide \d+ unbudgeted$/), { optional: true }),
  ], excluded: [
    { role: "textbox", name: /^Budget amount for /, reason: "editing it writes a budget; the budget specs cover that write" },
  ] } },
  { path: "/goals", ready: async (page) => {
    await expect(page.getByRole("tab", { name: "Save Up", exact: true })).toBeVisible({ timeout: PAGE_READY_MS });
  }, inventory: { scope: MAIN, excludedRegions: [TOP_BAR], controls: [
    control("button", "New Goal", opensDialog("Create a goal")),
    // The Save Up tab's empty state (this household has no goals).
    control("button", "Create Goal", opensDialog("Create a goal"), { optional: true }),
    control("tab", "Pay Down", sets("aria-selected")),
    control("tab", "Save Up", sets("aria-selected")),
    control("button", "Show archived goals", flipsName("button", /^Show archived goals$/, /^Hide archived goals$/)),
    control("button", "Create goal transfer", opensDialog("Transfer / Contribute")),
    control("button", "Goal accounts", opensDialog("Edit goal accounts")),
  ] } },
  { path: "/investments", ready: async (page) => {
    await expect(page.getByRole("heading", { name: "Investments", level: 1 })).toBeVisible({ timeout: PAGE_READY_MS });
  }, inventory: { scope: MAIN, excludedRegions: [TOP_BAR], absent: [
    { role: "button", name: "Filter", reason: "the dead holdings Filter button was removed (NEW-37)" },
  ], controls: [
    control("button", "Add Holding", opensDialog("Add Investment Holding")),
    // The Holdings tab's empty state (this household has no holdings).
    control("button", "Add Your First Holding", opensDialog("Add Investment Holding"), { optional: true }),
    control("button", "Record household price", opensDialog("Record household valuation price"), { optional: true }),
    ...INVESTMENT_TABS.map((tab) => control("tab", tab, sets("aria-selected"))),
    // Last: each refetches the portfolio in that currency.
    control("button", "USD", sets("aria-pressed")),
    control("button", "ZMW", sets("aria-pressed")),
  ] } },
  { path: "/reports", ready: async (page) => {
    // A new household's one-time widget setup is modal; skip it first.
    const onboarding = page.getByRole("dialog", { name: /welcome to your reports dashboard/i });
    await expect(onboarding).toBeVisible({ timeout: PAGE_READY_MS * 2 });
    await onboarding.getByRole("button", { name: /skip for now/i }).click();
    await expect(onboarding).toBeHidden();
    await expect(page.getByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
  }, inventory: { scope: MAIN, excludedRegions: [TOP_BAR], controls: [
    control("button", "Customize report settings", opensMenu("Edit Dashboard Widgets")),
    control("button", "Export report options", opensMenu("Export Current View")),
    // The default Annual Dashboard tab's own controls, checked before the report tabs switch views.
    control("button", "Customize Layout", opensDialog("Customize Dashboard")),
    control("button", "Widget options", opensMenu("Hide Widget")),
    ...["Line", "Area", "Bar"].map((type) => control("radio", `Switch to ${type} chart`, async (_page, target) => {
      await target.click();
      await expect(target).toHaveAttribute("data-state", "on");
    })),
    control("button", "Add Chart", opensDialog("Create Custom Chart")),
    control("button", "Create Chart", opensDialog("Create Custom Chart"), { optional: true }),
    ...REPORT_TABS.map((tab) => control("button", `${tab} report tab`, sets("aria-current", "page"))),
  ] } },
  { path: "/settings", ready: async (page) => {
    await expect(button(page, "Navigate to Profile settings")).toBeVisible({ timeout: PAGE_READY_MS });
  }, inventory: { scope: MAIN, excludedRegions: [TOP_BAR, { selector: "section[aria-label='Settings content']",
    reason: "the active section's own form; each settings section has its own spec" }], controls: [
    ...SETTINGS_SECTIONS.map(([label, slug]) => control("button", `Navigate to ${label} settings`, async (page, target) => {
      await target.click();
      await expect(page).toHaveURL(new RegExp(`/settings/${slug}$`));
      await expect(target).toHaveAttribute("aria-current", "page");
    })),
    // Last: it ends the session, so the inventory is re-read just before it.
    control("button", "Logout", async (page, target) => {
      await target.click();
      await expect(page).toHaveURL(/\/login$/);
      // Let the sign-in page finish loading, so the test does not end while
      // its requests are still being answered.
      await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
      await page.waitForLoadState("networkidle");
    }, { endsSession: true }),
  ] } },
];

/** Counts the page's requests that have neither finished nor failed. */
function trackInFlight(page: Page): () => number {
  const pending = new Set<Request>();
  page.on("request", (request) => pending.add(request));
  page.on("requestfinished", (request) => pending.delete(request));
  page.on("requestfailed", (request) => pending.delete(request));
  return () => pending.size;
}

async function runInventory(page: Page, path: string, ready: (page: Page) => Promise<void>, inventory: Inventory) {
  const inFlight = trackInFlight(page);
  await page.setViewportSize(DESKTOP);
  await signInAs(page, await householdWithAnExpense());
  await page.goto(path);
  await ready(page);
  await checkInventory(page, inventory, {
    timeout: PAGE_READY_MS,
    ready: () => ready(page),
    step: (title, body) => test.step(`${path}: ${title}`, body),
  });
  // A check that navigates and comes back (the sidebar's Reports link last)
  // can leave module and API requests in flight; the test must not end, and
  // close the context, while the harness is still answering them.
  await expect.poll(inFlight, { message: "no request is still in flight when the test ends", timeout: PAGE_READY_MS }).toBe(0);
}

test.describe("R18 control inventory", () => {
  test("every app-shell control (top bar and sidebar) is known and has an observable result", async ({ page }, testInfo) => {
    testInfo.setTimeout(240_000);
    await runInventory(page, "/", dashboardReady, SHELL);
  });

  for (const primary of PRIMARY_PAGES) {
    test(`every primary control on ${primary.path} is known and has an observable result`, async ({ page }, testInfo) => {
      testInfo.setTimeout(240_000);
      await runInventory(page, primary.path, primary.ready, primary.inventory);
    });
  }
});
