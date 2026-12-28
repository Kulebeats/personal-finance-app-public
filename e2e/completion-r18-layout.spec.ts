/**
 * R18 layout and control inventory (UX-02, NEW-37 labelling, UX misc).
 *
 * Phone project (`phone`, tag @phone-only), at every R18.1 width: 320, 360, 375,
 * 390 and 768 px wide, 812 px tall, on Dashboard, Transactions, the Add
 * Transaction dialog, the Filters panel, Accounts, Budget, Reports and Settings:
 * - the page never scrolls sideways (`scrollWidth <= innerWidth`);
 * - no visible control is clipped past the screen edge (the app shell hides
 *   overflow, so scrollWidth alone would miss a cut-off button);
 * - below 768 px, every visible control is at least 44 x 44 px;
 * - every visible control has an accessible name;
 * - below 768 px the sidebar is a drawer that fits; at 768 px the sidebar shows
 *   and the drawer trigger does not.
 * - the Notifications page at 320 px keeps every channel switch and its label
 *   inside the preferences content.
 *
 * Desktop (1280 px, project `chromium`): Reports and its tabs never scroll
 * sideways (UX misc), and the same control-name inventory holds.
 *
 * The household is populated through SQL with an account, an expense and a
 * transfer pair, so the populated layouts are measured, not just empty states.
 */
import { randomUUID } from "node:crypto";
import type { Locator } from "@playwright/test";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";

const MIN_TARGET_PX = 44;
/** R18.1 (FINAL_COMPLETION_SPEC.md, R18): content 100% wide at each of these widths. */
const PHONE_WIDTHS = [320, 360, 375, 390, 768] as const;
const PHONE_HEIGHT_PX = 812;
/** Tailwind `md`: from here the desktop sidebar replaces the drawer (TopBar.tsx, Sidebar.tsx). */
const DRAWER_BREAKPOINT_PX = 768;

/** Each page's own "ready" control; not every page's h1 is its name (Budget's is the period). */
const PHONE_PAGES: { path: string; ready: (page: Page) => Locator }[] = [
  { path: "/", ready: (page) => page.getByRole("heading", { name: "Dashboard", level: 1 }) },
  { path: "/transactions", ready: (page) => page.getByRole("heading", { name: "Transactions", level: 1 }) },
  { path: "/accounts", ready: (page) => page.getByRole("button", { name: "Add a new account", exact: true }) },
  { path: "/budget", ready: (page) => page.getByRole("button", { name: "Budget", exact: true }) },
  { path: "/reports", ready: (page) => page.getByRole("heading", { name: "Reports", level: 1 }) },
  // Below 768 px the section list is behind "Open settings menu"; from 768 px it is shown inline.
  { path: "/settings", ready: (page) => page.getByRole("button", { name: /^(Open settings menu|Navigate to Profile settings)$/ }) },
];

interface ControlProblem { kind: "clipped" | "small" | "unnamed"; control: string; box: string }
interface Geometry { scrollWidth: number; innerWidth: number; shellOverflow: number; problems: ControlProblem[] }

async function populatedHousehold(): Promise<CompletionFixture> {
  const fixture = await createCompletionFixture();
  const main = randomUUID(), savings = randomUUID(), out = randomUUID(), into = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private) VALUES
        ($1, $3, 'Everyday account with a long name', 'checking', 900, 'ZMW', false),
        ($2, $3, 'Savings', 'savings', 100, 'ZMW', false)`, [main, savings, fixture.householdId]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, 'Synthetic groceries at a long merchant name', 64.25, 'ZMW', 'expense', current_date)`,
      [fixture.householdId, main, fixture.expenseCategoryId, fixture.userId]);
      await client.query(`INSERT INTO transactions (id, household_id, account_id, owner_user_id, name, amount, currency, type, date,
          transfer_account_id, transfer_transaction_id, is_transfer_in) VALUES
        ($1, $3, $4, $6, 'Move to savings', 50, 'ZMW', 'transfer', current_date, $5, $2, false),
        ($2, $3, $5, $6, 'Move to savings', 50, 'ZMW', 'transfer', current_date, $4, $1, true)`,
      [out, into, fixture.householdId, main, savings, fixture.userId]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return fixture;
}

/** A new household's one-time widget setup dialog. It is modal: until it closes the page behind it is out of the accessibility tree. */
async function skipReportsOnboarding(page: Page, timeout?: number) {
  const onboarding = page.getByRole("dialog", { name: /welcome to your reports dashboard/i });
  await expect(onboarding).toBeVisible({ timeout });
  await onboarding.getByRole("button", { name: /skip for now/i }).click();
  await expect(onboarding).toBeHidden();
}

/** Waits for an opening dialog's zoom and fade to finish: mid-animation it is scaled down, so every box measures small. */
async function settled(dialog: Locator) {
  await dialog.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((animation) => animation.finished)));
}

/** Measures the page in the browser; `scope` limits the inventory to one dialog. */
function measure(page: Page, options: { checkTargets: boolean; scope?: string }): Promise<Geometry> {
  return page.evaluate(({ checkTargets, scope, minTarget }) => {
    const root: ParentNode = (scope && document.querySelector(scope)) || document;
    const selector = "button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=combobox], [role=tab], [role=switch], [role=checkbox], [role=menuitem], [role=radio]";
    const problems: { kind: "clipped" | "small" | "unnamed"; control: string; box: string }[] = [];
    const describe = (el: Element) => `${el.tagName.toLowerCase()}${el.id ? `#${el.id}` : ""} "${(el.getAttribute("aria-label") || el.textContent || "").trim().slice(0, 40)}"`;
    // The app shell's vertical scroller ([data-main-scroll]) also scrolls sideways
    // when content is too wide, so it never excuses a clipped control. Only a
    // component's own sideways scroller (a tab strip, a wide table) does.
    const mainScroller = document.querySelector("[data-main-scroll]");
    const isInSideScroller = (el: Element) => {
      for (let node = el.parentElement; node && node !== mainScroller && node !== document.body; node = node.parentElement) {
        const overflowX = getComputedStyle(node).overflowX;
        if (overflowX === "auto" || overflowX === "scroll") return true;
      }
      return false;
    };
    const nameOf = (el: Element) => {
      const labelledBy = el.getAttribute("aria-labelledby");
      const byIds = labelledBy ? labelledBy.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ") : "";
      const labels = "labels" in el ? Array.from((el as HTMLInputElement).labels ?? []).map((label) => label.textContent ?? "").join(" ") : "";
      const images = Array.from(el.querySelectorAll("img[alt]")).map((img) => img.getAttribute("alt") ?? "").join(" ");
      return [el.getAttribute("aria-label"), byIds, labels, el.textContent, el.getAttribute("title"), images,
        (el as HTMLInputElement).placeholder].join(" ").trim();
    };
    for (const el of Array.from(root.querySelectorAll(selector))) {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      if (rect.width === 0 || rect.height === 0 || style.visibility === "hidden" || el.closest("[aria-hidden=true], [inert]")) continue;
      // Visually hidden until focused (sr-only, e.g. "Skip to main content"): not a target anyone can see or tap.
      if (style.clip === "rect(0px, 0px, 0px, 0px)" || style.clipPath === "inset(50%)") continue;
      const box = `${Math.round(rect.left)},${Math.round(rect.top)} ${Math.round(rect.width)}x${Math.round(rect.height)}`;
      if ((rect.right > window.innerWidth + 1 || rect.left < -1) && !isInSideScroller(el)) problems.push({ kind: "clipped", control: describe(el), box });
      if (checkTargets && (rect.width < minTarget || rect.height < minTarget)) problems.push({ kind: "small", control: describe(el), box });
      if (!nameOf(el)) problems.push({ kind: "unnamed", control: describe(el), box });
    }
    const shellOverflow = mainScroller ? mainScroller.scrollWidth - mainScroller.clientWidth : 0;
    return { scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth, shellOverflow, problems };
  }, { ...options, minTarget: MIN_TARGET_PX });
}

function expectClean(where: string, geometry: Geometry) {
  expect.soft(geometry.scrollWidth, `${where}: page scrolls sideways`).toBeLessThanOrEqual(geometry.innerWidth);
  expect.soft(geometry.shellOverflow, `${where}: content area scrolls sideways`).toBeLessThanOrEqual(0);
  expect.soft(geometry.problems, `${where}: control problems`).toEqual([]);
}

/** Check the cards and clipping ancestors as well as the viewport. */
async function expectNotificationChannelsFit(panel: Locator) {
  const problems = await panel.evaluate((settings) => {
    const issues: string[] = [];
    const withinWidth = (rect: DOMRect, box: Element) => {
      const left = box.getBoundingClientRect().left + box.clientLeft;
      return rect.left >= left - 1 && rect.right <= left + box.clientWidth + 1;
    };
    const withinHeight = (rect: DOMRect, box: Element) => {
      const top = box.getBoundingClientRect().top + box.clientTop;
      return rect.top >= top - 1 && rect.bottom <= top + box.clientHeight + 1;
    };
    for (const control of settings.querySelectorAll<HTMLButtonElement>('button[role="switch"]')) {
      const name = control.getAttribute("aria-label") ?? "Unnamed switch";
      const labels = Array.from(control.labels ?? []);
      if (!control.id || document.querySelectorAll(`#${CSS.escape(control.id)}`).length !== 1 || labels.length !== 1) {
        issues.push(`${name}: expected one linked label and a unique control ID`);
      }
      const card = control.closest('[role="group"]');
      if (!card) {
        issues.push(`${name}: expected a notification card`);
        continue;
      }
      for (const target of [control, ...labels]) {
        const rect = target.getBoundingClientRect();
        if (!rect.width || !rect.height || getComputedStyle(target).visibility !== "visible" ||
          !withinWidth(rect, card) || !withinHeight(rect, card) || !withinWidth(rect, settings) ||
          rect.left < -1 || rect.right > window.innerWidth + 1) {
          issues.push(`${name}: ${target.tagName} outside its visible card or panel`);
        }
        for (let parent = target.parentElement; parent && parent !== settings; parent = parent.parentElement) {
          const { overflowX, overflowY } = getComputedStyle(parent);
          const clippedHorizontally = overflowX !== "visible" &&
            (!withinWidth(rect, parent) || parent.scrollWidth > parent.clientWidth + 1);
          const clippedVertically = overflowY !== "visible" && !withinHeight(rect, parent);
          if (clippedHorizontally || clippedVertically) {
            issues.push(`${name}: ${target.tagName} clipped by a nested container`);
            break;
          }
        }
      }
    }
    return issues;
  });
  expect(problems).toEqual([]);
}

for (const width of PHONE_WIDTHS) {
  const isDrawerLayout = width < DRAWER_BREAKPOINT_PX;
  // Phone widths are touch-first, so every control must be a 44 px target. From 768 px the
  // desktop shell (sidebar, command-palette button) takes over; fit and names still hold there.
  const checkTargets = isDrawerLayout;

  test.describe(`R18 phone layout at ${width} px @phone-only`, () => {
    test.beforeEach(async ({ page }) => {
      await page.setViewportSize({ width, height: PHONE_HEIGHT_PX });
    });

    test(`primary pages fit, controls are reachable${checkTargets ? ", large enough" : ""} and named`, async ({ page }, testInfo) => {
      testInfo.setTimeout(240_000);
      await signInAs(page, await populatedHousehold());
      expect(await page.evaluate(() => window.innerWidth), "the viewport is the width under test").toBe(width);
      for (const { path, ready } of PHONE_PAGES) {
        await page.goto(path);
        if (path === "/reports") await skipReportsOnboarding(page, 30_000);
        await expect(ready(page)).toBeVisible({ timeout: 30_000 });
        await page.waitForLoadState("networkidle");
        expectClean(`${width}px ${path}`, await measure(page, { checkTargets }));
      }
    });

    if (width === 320) {
      test("notification channel switches and labels fit the settings panel", async ({ page }, testInfo) => {
        testInfo.setTimeout(120_000);
        const fixture = await createCompletionFixture();
        await signInAs(page, fixture);
        const origin = new URL(page.url()).origin;
        const writes: string[] = [];
        page.on("request", (request) => {
          const { pathname } = new URL(request.url());
          if (request.method() !== "GET" && request.method() !== "HEAD" &&
            (pathname === "/api/settings/notifications" || pathname.startsWith("/api/notifications/push/"))) {
            writes.push(`${request.method()} ${pathname}`);
          }
        });
        const [preferences] = await Promise.all([
          page.waitForResponse(response =>
            response.url() === `${origin}/api/settings/notifications` && response.request().method() === "GET", { timeout: 60_000 }),
          page.goto("/settings/notifications"),
        ]);
        expect(preferences.status()).toBe(200);
        expect(preferences.request().headers()).toMatchObject({
          "x-capital-subject": fixture.userId, "x-capital-household": fixture.householdId,
        });
        expect(await preferences.json()).toMatchObject({ success: true, data: { preferences: expect.any(Array) } });

        const panel = page.getByRole("region", { name: "Settings content" });
        await expect(panel.getByRole("heading", { name: "Notification Preferences", exact: true })).toBeVisible();
        const largeTransactions = panel.getByRole("group", { name: "Large Transactions", exact: true });
        await expect(largeTransactions.getByRole("switch")).toHaveCount(3);
        for (const [channel, label] of [["in-app", "In-App"], ["email", "Email"], ["push", "Push"]]) {
          const control = largeTransactions.getByRole("switch", { name: `Enable Large Transactions ${channel} notifications`, exact: true });
          await expect(control).toBeVisible();
          expect(await control.evaluate(el =>
            el instanceof HTMLButtonElement ? el.labels?.[0]?.textContent?.trim() : null,
          )).toBe(label);
        }
        expect(await page.evaluate(() => window.innerWidth)).toBe(width);
        expectClean(`${width}px notification settings`, await measure(page, {
          checkTargets: true, scope: 'section[aria-label="Settings content"]',
        }));
        await expectNotificationChannelsFit(panel);

        const inApp = largeTransactions.getByRole("switch", { name: "Enable Large Transactions in-app notifications", exact: true });
        const original = await inApp.getAttribute("aria-checked");
        expect(original).toMatch(/^(true|false)$/);
        await inApp.focus();
        await expect(inApp).toBeFocused();
        await page.keyboard.press("Space");
        await expect(inApp).toHaveAttribute("aria-checked", original === "true" ? "false" : "true");
        await page.keyboard.press("Space");
        await expect(inApp).toHaveAttribute("aria-checked", original === "true" ? "true" : "false");
        expect(writes).toEqual([]);
      });
    }

    test("the Add Transaction dialog fits and its controls are named", async ({ page }) => {
      await signInAs(page, await populatedHousehold());
      await page.goto("/transactions");
      // The button only renders inside the signed-in Transactions page. Wait for that page
      // (with the same budget the page walk above gives it) so a session that fails to load
      // fails here, as "page not ready", instead of as an unexplained click timeout.
      await expect(page.getByRole("heading", { name: "Transactions", level: 1 }),
        "the signed-in Transactions page has rendered").toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: "Add Transaction", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Add Transaction", exact: true });
      await expect(dialog).toBeVisible();
      await settled(dialog);
      expectClean(`${width}px Add Transaction dialog`, await measure(page, { checkTargets, scope: "[role=dialog]" }));
    });

    test("the Filters panel fits in every category and applies a choice", async ({ page }) => {
      await signInAs(page, await populatedHousehold());
      await page.goto("/transactions");
      await expect(page.getByRole("heading", { name: "Transactions", level: 1 })).toBeVisible({ timeout: 30_000 });
      await page.getByRole("button", { name: /^Filters\b/ }).click();
      const panel = page.getByRole("dialog", { name: "Transaction filters", exact: true });
      await expect(panel).toBeVisible();
      await settled(panel);
      for (const category of ["Categories", "Accounts", "Tags", "Amount", "Status", "Type"]) {
        await panel.getByRole("tab", { name: category, exact: true }).click();
        expectClean(`${width}px Filters > ${category}`, await measure(page, { checkTargets, scope: "[role=dialog]" }));
      }
      await panel.getByRole("checkbox", { name: "Expense", exact: true }).check();
      await panel.getByRole("button", { name: "Apply", exact: true }).click();
      await expect(page).toHaveURL((url) => url.searchParams.get("type") === "expense");
    });

    if (isDrawerLayout) {
      test("the navigation drawer covers the content and every link fits", async ({ page }) => {
        await signInAs(page, await populatedHousehold());
        await expect(page.getByRole("navigation", { name: "Application navigation" })).toBeHidden();
        await page.getByRole("button", { name: "Open application navigation" }).click();
        await expect(page.getByRole("dialog")).toBeVisible();
        await settled(page.getByRole("dialog"));
        expectClean(`${width}px navigation drawer`, await measure(page, { checkTargets: true, scope: "[role=dialog]" }));
      });
    } else {
      test("the sidebar is shown in place of the drawer trigger", async ({ page }) => {
        await signInAs(page, await populatedHousehold());
        await expect(page.getByRole("navigation", { name: "Application navigation" })).toBeVisible();
        await expect(page.getByRole("button", { name: "Open application navigation" })).toBeHidden();
      });
    }
  });
}

test.describe("R18 desktop reports width at 1280 px", () => {
  test("Reports and its tabs never scroll sideways; every control is named", async ({ page }, testInfo) => {
    testInfo.setTimeout(180_000);
    await page.setViewportSize({ width: 1280, height: 800 });
    await signInAs(page, await populatedHousehold());
    await page.goto("/reports");
    await skipReportsOnboarding(page, 60_000);
    await expect(page.getByRole("heading", { name: "Reports", level: 1 })).toBeVisible();
    const tabs = page.getByRole("button", { name: / report tab/i });
    const count = await tabs.count();
    expect(count).toBeGreaterThan(1);
    for (let index = 0; index < count; index += 1) {
      const tab = tabs.nth(index);
      const label = (await tab.getAttribute("aria-label")) ?? `tab ${index}`;
      await tab.click();
      await page.waitForLoadState("networkidle");
      expectClean(`Reports > ${label}`, await measure(page, { checkTargets: false }));
    }
  });
});
