/**
 * NEW-37 in the browser. Each behaviour below was proven only in jsdom
 * (AccountDetailHeader.copy, DashboardGreeting, transferLeg,
 * GoalCreationWizard.validation tests); here the real app shows it.
 *
 * - "Copy balance history" puts the account's authorised CSV on the real
 *   clipboard, byte for byte what the export route returns, and says so.
 * - The dashboard greets the user by name for the household's time of day,
 *   never "User".
 * - Each transfer leg in the Transactions list names its direction and
 *   counterpart account.
 * - The goal wizard does not fail silently: Continue on an empty form
 *   announces what is missing, marks the inputs, and sends nothing.
 * - The two CSV export buttons (Transactions "Export", Accounts "Download CSV
 *   export") start a real download whose file holds the household's rows.
 *
 * Desktop (chromium project). Synthetic data only, seeded by SQL.
 */
import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Download } from "@playwright/test";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";

const DESKTOP = { width: 1280, height: 800 };
const READY_MS = 30_000;
const MAIN_ACCOUNT = "Everyday";
const SAVINGS_ACCOUNT = "Savings";
const EXPENSE_NAME = "Synthetic NEW37 groceries";
const TRANSFER_NAME = "Move to savings";
const EXPENSE_AMOUNT = "64.25";
const TRANSFER_AMOUNT = "50";
const MAIN_BALANCE = "900";
const SAVINGS_BALANCE = "100";
const FIRST_NAME = "Synthia";
/** 10:30 UTC is 12:30 in the household display zone (default Africa/Lusaka, UTC+2): afternoon there, morning in UTC. */
const PINNED_UTC_TIME = "T10:30:00Z";
/** Seeded balance snapshots (account_balance_snapshots), oldest first. */
const SNAPSHOT_BALANCES = ["850.75", "875.25"];

interface Household { fixture: CompletionFixture; mainId: string; savingsId: string }

async function household(): Promise<Household> {
  const fixture = await createCompletionFixture();
  const mainId = randomUUID(), savingsId = randomUUID(), out = randomUUID(), into = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private) VALUES
        ($1, $3, $4, 'checking', $6, 'ZMW', false), ($2, $3, $5, 'savings', $7, 'ZMW', false)`,
      [mainId, savingsId, fixture.householdId, MAIN_ACCOUNT, SAVINGS_ACCOUNT, MAIN_BALANCE, SAVINGS_BALANCE]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, $5, $6, 'ZMW', 'expense', current_date)`,
      [fixture.householdId, mainId, fixture.expenseCategoryId, fixture.userId, EXPENSE_NAME, EXPENSE_AMOUNT]);
      await client.query(`INSERT INTO transactions (id, household_id, account_id, owner_user_id, name, amount, currency, type, date,
          transfer_account_id, transfer_transaction_id, is_transfer_in) VALUES
        ($1, $3, $4, $6, $7, $8, 'ZMW', 'transfer', current_date, $5, $2, false),
        ($2, $3, $5, $6, $7, $8, 'ZMW', 'transfer', current_date, $4, $1, true)`,
      [out, into, fixture.householdId, mainId, savingsId, fixture.userId, TRANSFER_NAME, TRANSFER_AMOUNT]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return { fixture, mainId, savingsId };
}

async function signIn(page: Page, fixture: CompletionFixture) {
  await page.setViewportSize(DESKTOP);
  await signInAs(page, fixture);
}

async function downloadedText(download: Download): Promise<string> {
  const file = await download.path();
  if (!file) throw new Error(`download ${download.suggestedFilename()} has no file`);
  return readFile(file, "utf8");
}

/** A decimal string without its sign or trailing fractional zeros, so "900.00", "900" and "-900" compare equal. */
function magnitude(value: string): string {
  const [whole, fraction = ""] = value.trim().replace(/^"|"$/g, "").replace(/^-/, "").split(".");
  const kept = fraction.replace(/0+$/, "");
  return kept ? `${whole}.${kept}` : whole;
}

/** The `column` cell of the first CSV row holding `name` (the seeded values contain no commas). */
function cellFor(csv: string, name: string, column: string): string {
  const [header, ...rows] = csv.split(/\r?\n/).map((line) => line.split(",").map((cell) => cell.replace(/^"|"$/g, "")));
  const index = header.indexOf(column);
  expect(index, `the CSV has a ${column} column`).toBeGreaterThanOrEqual(0);
  const row = rows.find((cells) => cells.includes(name));
  if (!row) throw new Error(`the CSV has no row for ${name}`);
  return row[index] ?? "";
}

test("Copy balance history puts the authorised CSV on the clipboard", async ({ page }) => {
  const { fixture, mainId } = await household();
  await withFixtureClient((client) => client.query(`INSERT INTO account_balance_snapshots (account_id, date, balance)
    VALUES ($1, current_date - 2, $2), ($1, current_date - 1, $3)`, [mainId, ...SNAPSHOT_BALANCES]));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, fixture);
  await page.goto(`/accounts/${mainId}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click({ timeout: READY_MS });
  const exported = page.waitForResponse((response) =>
    new URL(response.url()).pathname === `/api/accounts/${mainId}/balance-history/export`);
  await page.getByRole("menuitem", { name: "Copy balance history", exact: true }).click();
  expect((await exported).status()).toBe(200);
  await expect(page.getByText("Balance history copied", { exact: true })).toBeVisible();

  // Read-back: the clipboard holds exactly what the export route serves for this account.
  const served = await page.request.get(`/api/accounts/${mainId}/balance-history/export`);
  expect(served.status()).toBe(200);
  const csv = await served.text();
  // The seeded history rows, not only the header (with no history the route exports one current-balance row).
  const [header, ...rows] = csv.split(/\r?\n/);
  expect(header).toBe("Date,Amount");
  for (const row of rows) expect(row).toMatch(/^\d{4}-\d{2}-\d{2},/);
  expect(rows.map((row) => magnitude(row.split(",")[1] ?? ""))).toEqual(SNAPSHOT_BALANCES.map(magnitude));
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(csv);
});

test("the dashboard greets the user by name for the household's time of day", async ({ page }) => {
  const { fixture } = await household();
  await withFixtureClient((client) => client.query("UPDATE users SET first_name = $2 WHERE id = $1", [fixture.userId, FIRST_NAME]));
  // Pin the browser clock (timers keep running): the greeting follows the
  // household's zone, where it is afternoon, not UTC, where it is morning.
  await page.clock.setFixedTime(new Date(`${new Date().toISOString().slice(0, 10)}${PINNED_UTC_TIME}`));
  await signIn(page, fixture);
  await expect(page.getByText(`Good afternoon, ${FIRST_NAME}`, { exact: true })).toBeVisible({ timeout: READY_MS });
  await expect(page.getByText(/^Good (morning|evening)/)).toHaveCount(0);
  await expect(page.getByText(/, User$/)).toHaveCount(0);
});

test("each transfer leg names its direction and counterpart", async ({ page }) => {
  const { fixture } = await household();
  await signIn(page, fixture);
  await page.goto("/transactions");
  await expect(page.getByRole("heading", { name: "Transactions", level: 1 })).toBeVisible({ timeout: READY_MS });
  await expect(page.getByText(`Transfer to ${SAVINGS_ACCOUNT}`, { exact: true })).toBeVisible({ timeout: READY_MS });
  await expect(page.getByText(`Transfer from ${MAIN_ACCOUNT}`, { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(`^View ${TRANSFER_NAME}, Transfer to ${SAVINGS_ACCOUNT}, `) })).toBeVisible();
  await expect(page.getByRole("button", { name: new RegExp(`^View ${TRANSFER_NAME}, Transfer from ${MAIN_ACCOUNT}, `) })).toBeVisible();
});

test("the goal wizard says what is missing and sends nothing", async ({ page }) => {
  const { fixture } = await household();
  await signIn(page, fixture);
  const goalWrites: string[] = [];
  page.on("request", (request) => {
    if (request.method() !== "GET" && new URL(request.url()).pathname.startsWith("/api/goals")) goalWrites.push(request.url());
  });
  await page.goto("/goals");
  await page.getByRole("button", { name: "New Goal", exact: true }).click({ timeout: READY_MS });
  const wizard = page.getByRole("dialog", { name: "Create a goal", exact: true });
  await expect(wizard).toBeVisible();
  await wizard.getByRole("button", { name: "Continue", exact: true }).click();

  const summary = wizard.getByRole("alert");
  for (const message of ["Enter a goal name", "Enter a target amount", "Specify the goal type"]) {
    await expect(summary).toContainText(message);
  }
  await expect(summary).toBeFocused();
  const name = wizard.getByLabel("Goal name", { exact: true });
  await expect(name).toHaveAttribute("aria-invalid", "true");
  await wizard.getByRole("link", { name: "Enter a goal name", exact: true }).click();
  await expect(name).toBeFocused();
  await expect(wizard).toBeVisible();
  expect(goalWrites, "an invalid goal is never sent").toEqual([]);
});

test("Transactions Export downloads a CSV holding the household's transactions", async ({ page }) => {
  const { fixture } = await household();
  await signIn(page, fixture);
  await page.goto("/transactions");
  await expect(page.getByText(EXPENSE_NAME, { exact: true }).first()).toBeVisible({ timeout: READY_MS });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Export", exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.csv$/);
  const csv = await downloadedText(download);
  expect(magnitude(cellFor(csv, EXPENSE_NAME, "Amount"))).toBe(EXPENSE_AMOUNT);
  expect(magnitude(cellFor(csv, TRANSFER_NAME, "Amount"))).toBe(TRANSFER_AMOUNT);
});

test("Accounts Download CSV export downloads a CSV holding the household's accounts", async ({ page }) => {
  const { fixture } = await household();
  await signIn(page, fixture);
  await page.goto("/accounts");
  await expect(page.getByRole("button", { name: "Add a new account", exact: true })).toBeVisible({ timeout: READY_MS });
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download CSV export", exact: true }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.csv$/);
  const csv = await downloadedText(download);
  expect(magnitude(cellFor(csv, MAIN_ACCOUNT, "Balance"))).toBe(MAIN_BALANCE);
  expect(magnitude(cellFor(csv, SAVINGS_ACCOUNT, "Balance"))).toBe(SAVINGS_BALANCE);
});
