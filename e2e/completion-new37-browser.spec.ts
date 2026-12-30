/**
 * NEW-37 in the browser. Each behaviour below was proven only in jsdom
 * (AccountDetailHeader.copy, DashboardGreeting, transferLeg,
 * GoalCreationWizard.validation tests); here the real app shows it.
 *
 * - "Copy balance history" sends the authorised CSV unchanged to the native
 *   clipboard, reads back the same history, and says it was copied.
 * - The dashboard greets the user by name for the time of day in the user's
 *   display zone (not the browser's), never "User".
 * - Each transfer leg in the Transactions list names its direction and
 *   counterpart account.
 * - The goal wizard does not fail silently: Continue on an empty form
 *   announces what is missing, marks the inputs, and sends nothing.
 * - The two CSV export buttons (Transactions "Export", Accounts "Download CSV
 *   export") start a real download whose file holds exactly the household's
 *   visible rows: no other household's, no peer's private ones.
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
const TRANSFER_AMOUNT = "50.00";
const MAIN_BALANCE = "900.00";
const SAVINGS_BALANCE = "100.00";
/** The fixture's expense category (createCompletionFixture). */
const EXPENSE_CATEGORY = "Golden Expense";
const FIRST_NAME = "Synthia";
/** 10:30 UTC is 12:30 in Africa/Lusaka (UTC+2): afternoon there, morning in the browser's own zone (UTC). */
const PINNED_UTC_TIME = "T10:30:00Z";
const DISPLAY_ZONE = "Africa/Lusaka";
/** Seeded balance snapshots (account_balance_snapshots) on fixed past dates, oldest first. */
const SNAPSHOTS = [["2026-11-10", "850.75"], ["2026-11-11", "875.25"]] as const;
/**
 * Names the signed-in user must never export: another household's account
 * and transaction, and a household peer's private account and transaction
 * (Rule 11).
 */
const FOREIGN_ACCOUNT = "Foreign NEW37 account";
const FOREIGN_ROW = "Foreign NEW37 row";
const PEER_ACCOUNT = "Peer private NEW37 account";
const PEER_ROW = "Peer private NEW37 row";
const HIDDEN_NAMES = [FOREIGN_ACCOUNT, FOREIGN_ROW, PEER_ACCOUNT, PEER_ROW];

interface Household { fixture: CompletionFixture; mainId: string; savingsId: string }

async function household(): Promise<Household> {
  const fixture = await createCompletionFixture();
  const foreign = await createCompletionFixture();
  const mainId = randomUUID(), savingsId = randomUUID(), out = randomUUID(), into = randomUUID();
  const foreignAccountId = randomUUID(), peerId = randomUUID(), peerAccountId = randomUUID();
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
      // Another household's account and transaction.
      await client.query("INSERT INTO accounts (id, household_id, name, type, balance, currency) VALUES ($1, $2, $3, 'checking', 7, 'ZMW')",
        [foreignAccountId, foreign.householdId, FOREIGN_ACCOUNT]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date)
        VALUES ($1, $2, $3, $4, $5, 7, 'ZMW', 'expense', current_date)`,
      [foreign.householdId, foreignAccountId, foreign.expenseCategoryId, foreign.userId, FOREIGN_ROW]);
      // A peer in the same household, with a private account and a private transaction in it.
      await client.query(`INSERT INTO users (id, username, email, password_hash, email_verified)
        SELECT $1, $2, $3, password_hash, true FROM users WHERE id = $4`, [peerId, peerId, `peer-${peerId}@example.invalid`, fixture.userId]);
      await client.query("INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')", [fixture.householdId, peerId]);
      await client.query(`INSERT INTO accounts (id, household_id, name, type, balance, currency, is_private, owner_user_id)
        VALUES ($1, $2, $3, 'checking', 9, 'ZMW', true, $4)`, [peerAccountId, fixture.householdId, PEER_ACCOUNT, peerId]);
      await client.query(`INSERT INTO transactions (household_id, account_id, category_id, owner_user_id, name, amount, currency, type, date, is_private)
        VALUES ($1, $2, $3, $4, $5, 9, 'ZMW', 'expense', current_date, true)`,
      [fixture.householdId, peerAccountId, fixture.expenseCategoryId, peerId, PEER_ROW]);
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

/** The database's current date (the seeded transactions' date), as YYYY-MM-DD. */
async function seededDate(): Promise<string> {
  const { rows: [row] } = await withFixtureClient((client) => client.query<{ today: string }>("SELECT current_date::text AS today"));
  return row.today;
}

/** A CSV's lines, unsplit: each expected row is compared as the exact text the export wrote. */
const csvLines = (csv: string): string[] => csv.split(/\r?\n/);

function expectNoHiddenRows(csv: string) {
  for (const name of HIDDEN_NAMES) expect(csv, `${name} is not exported`).not.toContain(name);
}

test("Copy balance history puts the authorised CSV on the clipboard", async ({ page }) => {
  const { fixture, mainId } = await household();
  await withFixtureClient((client) => client.query(`INSERT INTO account_balance_snapshots (account_id, date, balance)
    VALUES ($1, $2, $3), ($1, $4, $5)`, [mainId, ...SNAPSHOTS.flat()]));
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
  await signIn(page, fixture);
  await page.goto(`/accounts/${mainId}`);
  await page.getByRole("button", { name: "Edit", exact: true }).click({ timeout: READY_MS });
  // Observe the argument without changing the native write or its result.
  const capture = await page.evaluateHandle(() => {
    const clipboard = navigator.clipboard;
    const ownWriteText = Object.getOwnPropertyDescriptor(clipboard, "writeText");
    const writeText = clipboard.writeText.bind(clipboard);
    const writes: string[] = [];
    clipboard.writeText = (text) => {
      writes.push(text);
      return writeText(text);
    };
    return () => {
      if (ownWriteText) Object.defineProperty(clipboard, "writeText", ownWriteText);
      else Reflect.deleteProperty(clipboard, "writeText");
      return writes;
    };
  });
  const exportPath = `/api/accounts/${mainId}/balance-history/export`;
  const exported = page.waitForResponse((response) =>
    new URL(response.url()).pathname === exportPath);
  await page.getByRole("menuitem", { name: "Copy balance history", exact: true }).click();
  const response = await exported;
  expect(response.status()).toBe(200);
  await expect(page.getByText("Balance history copied", { exact: true })).toBeVisible();
  const writes = await capture.evaluate((restore) => restore());
  await capture.dispose();

  // Chromium keeps no body for the attachment response, so fetch the same
  // route independently through the signed-in session.
  const served = await page.request.get(exportPath);
  expect(served.status()).toBe(200);
  const servedBody = await served.body();
  const seededCsv = ["Date,Amount", ...SNAPSHOTS.map(([date, balance]) => `${date},${balance}`)].join("\n");
  expect(servedBody).toEqual(Buffer.from(seededCsv, "utf8"));
  const servedCsv = servedBody.toString("utf8");
  expect(writes).toEqual([servedCsv]);

  // Windows can return CRLF from the real clipboard after an exact LF write.
  const clipboard = await page.evaluate(() => navigator.clipboard.readText());
  const expectedReadbacks = [servedCsv];
  if (process.platform === "win32") expectedReadbacks.push(servedCsv.replace(/\n/g, "\r\n"));
  expect(expectedReadbacks).toContain(clipboard);
});

test.describe("greeting zone", () => {
  // The browser runs in UTC, where 10:30 is morning: only the display zone makes it afternoon.
  test.use({ timezoneId: "UTC" });

  test("the dashboard greets the user by name for the time of day in the display zone", async ({ page }) => {
    const { fixture } = await household();
    await withFixtureClient(async (client) => {
      await client.query("UPDATE users SET first_name = $2 WHERE id = $1", [fixture.userId, FIRST_NAME]);
      const { rowCount } = await client.query("UPDATE user_display_settings SET timezone = $2 WHERE user_id = $1", [fixture.userId, DISPLAY_ZONE]);
      if (rowCount !== 1) throw new Error(`expected one display-settings row, updated ${rowCount}`);
    });
    // Pin the browser clock (timers keep running).
    await page.clock.setFixedTime(new Date(`${new Date().toISOString().slice(0, 10)}${PINNED_UTC_TIME}`));
    await signIn(page, fixture);
    await expect(page.getByText(`Good afternoon, ${FIRST_NAME}`, { exact: true })).toBeVisible({ timeout: READY_MS });
    await expect(page.getByText(/^Good (morning|evening)/)).toHaveCount(0);
    await expect(page.getByText(/, User$/)).toHaveCount(0);
  });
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
  // The summary panel's second view offers the same file.
  await page.getByRole("button", { name: "Next summary view", exact: true }).click();
  const [summaryDownload] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Download CSV", exact: true }).click(),
  ]);
  expect(await downloadedText(summaryDownload)).toBe(csv);
  const date = await seededDate();
  // Every row in full: the stored amount with its type, so a sign or type
  // reversal changes the row, and nothing else is exported.
  const [header, ...rows] = csvLines(csv);
  expect(header).toBe("Date,Name,Amount,Currency,Type,Category,Account,Notes,Reviewed");
  expect([...rows].sort()).toEqual([
    `${date},${EXPENSE_NAME},${EXPENSE_AMOUNT},ZMW,expense,${EXPENSE_CATEGORY},${MAIN_ACCOUNT},,No`,
    `${date},${TRANSFER_NAME},${TRANSFER_AMOUNT},ZMW,transfer,,${MAIN_ACCOUNT},,No`,
    `${date},${TRANSFER_NAME},${TRANSFER_AMOUNT},ZMW,transfer,,${SAVINGS_ACCOUNT},,No`,
  ].sort());
  expectNoHiddenRows(csv);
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
  // The account rows run from the header to the first blank line; the summary lines follow.
  const [header, ...rest] = csvLines(csv);
  expect(header).toBe("Account Name,Type,Institution,Balance,Currency,Is Asset");
  const blank = rest.indexOf("");
  expect(blank, "the account rows end at a blank line").toBeGreaterThanOrEqual(0);
  expect(rest.slice(0, blank).sort()).toEqual([
    `${MAIN_ACCOUNT},checking,,${MAIN_BALANCE},ZMW,true`,
    `${SAVINGS_ACCOUNT},savings,,${SAVINGS_BALANCE},ZMW,true`,
  ].sort());
  expectNoHiddenRows(csv);
});
