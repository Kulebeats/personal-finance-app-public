import { randomUUID } from "node:crypto";
import type { Response } from "@playwright/test";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";

/**
 * AH-08 (d): a synthetic user erases their own account from Settings >
 * Security. The screen asks for the password and the typed word DELETE, the
 * server then demands a fresh step-up, and after the erasure the browser is on
 * the sign-in page. Signing in again with the same address and password fails,
 * and the database holds no trace of the address or the household.
 */
test("a user erases their account and can no longer sign in", async ({ page }) => {
  const fixture = await createCompletionFixture();
  await signInAs(page, fixture);
  await page.goto("/settings/security");

  await expect(page.getByText(/This cannot be undone/)).toBeVisible();
  await page.getByRole("button", { name: "Delete my account", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete your account permanently?" });
  await dialog.getByLabel("Current password", { exact: true }).fill(fixture.password);
  await dialog.getByLabel("Type DELETE to confirm", { exact: true }).fill("DELETE");

  const erased = page.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname === "/api/settings/account/delete" && response.status() !== 401);
  await dialog.getByRole("button", { name: "Permanently delete account", exact: true }).click();

  // The route needs a DESTRUCTIVE step-up that a fresh sign-in does not give.
  const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
  await stepUp.getByLabel("Password", { exact: true }).fill(fixture.password);
  await stepUp.getByRole("button", { name: "Confirm", exact: true }).click();
  expect((await erased).status()).toBe(200);
  await expect(page).toHaveURL(/\/login$/);

  const stored = await withFixtureClient(async (client) => ({
    users: (await client.query("SELECT 1 FROM users WHERE lower(email) = lower($1)", [fixture.email])).rowCount,
    household: (await client.query("SELECT 1 FROM households WHERE id = $1", [fixture.householdId])).rowCount,
  }));
  expect(stored).toEqual({ users: 0, household: 0 });

  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  const login = page.waitForResponse((response) => response.request().method() === "POST"
    && new URL(response.url()).pathname === "/api/auth/login");
  await page.getByRole("button", { name: /sign in/i }).click();
  expect((await login).status()).toBe(401);
  await expect(page).toHaveURL(/\/login$/);
});

const DELETE_ACCOUNT = "/api/settings/account/delete";
const STEP_UP = "/api/settings/security/step-up";
const SESSION = "/api/auth/session";
const SHARED_ACCOUNT = "Synthetic shared erasure account";
const SHARED_EXPENSE = "Synthetic shared erasure expense";
type Subject = Pick<CompletionFixture, "userId" | "email" | "password">;

function responseFor(page: Page, path: string, method: "GET" | "POST" = "POST") {
  const url = new URL(path, page.url()).href;
  return page.waitForResponse(response => response.url() === url && response.request().method() === method);
}

/**
 * The app leaves for /login as soon as it has read the last answer, and a body the browser has not
 * finished by then can never be read from here. So copy each answer inside the page, before the app gets it.
 */
async function copyAnswers(page: Page, paths: string[]) {
  const copies = new Map<string, string>();
  await page.exposeFunction("keepAnswer", (path: string, body: string) => { copies.set(path, body); });
  await page.evaluate(watched => {
    const send = window.fetch.bind(window);
    const { keepAnswer } = window as unknown as { keepAnswer: (path: string, body: string) => Promise<void> };
    window.fetch = async (...request: Parameters<typeof fetch>) => {
      const response = await send(...request);
      const path = new URL(response.url).pathname;
      if (watched.includes(path)) await keepAnswer(path, await response.clone().text());
      return response;
    };
  }, paths);
  return (path: string) => JSON.parse(copies.get(path) ?? "null");
}

async function expectScope(response: Response, userId: string, householdId: string | null) {
  expect(await response.request().headerValue("x-capital-subject")).toBe(userId);
  expect(await response.request().headerValue("x-capital-household")).toBe(householdId);
}

async function sessionStatus(page: Page) {
  const status = await page.request.get(SESSION);
  expect(status.status()).toBe(200);
  const body = await status.json();
  expect(body.success).toBe(true);
  return body.data;
}

async function eraseFromSecurity(page: Page, subject: Subject, householdId: string | null) {
  await page.getByRole("button", { name: "Delete my account", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Delete your account permanently?", exact: true });
  await dialog.getByLabel("Current password", { exact: true }).fill(subject.password);
  await dialog.getByLabel("Type DELETE to confirm", { exact: true }).fill("DELETE");
  const [challenge] = await Promise.all([
    responseFor(page, DELETE_ACCOUNT),
    dialog.getByRole("button", { name: "Permanently delete account", exact: true }).click(),
  ]);
  await expectScope(challenge, subject.userId, householdId);
  expect(challenge.status()).toBe(401);
  expect(await challenge.json()).toMatchObject({
    success: false, requiresStepUp: true, level: "DESTRUCTIVE", error: { code: "STEP_UP_REQUIRED" },
  });
  const before = await withFixtureClient(client => client.query(`SELECT erased_at IS NOT NULL AS erased,
    EXISTS (SELECT 1 FROM audit_logs WHERE entity_type='user_account' AND action='DELETE' AND entity_id=$1) AS audited
    FROM users WHERE id=$1`, [subject.userId]));
  expect(before.rows).toEqual([{ erased: false, audited: false }]);

  const stepUp = page.getByRole("dialog", { name: "Confirm it's you", exact: true });
  await stepUp.getByLabel("Password", { exact: true }).fill(subject.password);
  const answerOf = await copyAnswers(page, [STEP_UP, DELETE_ACCOUNT]);
  const [verified, erased] = await Promise.all([
    responseFor(page, STEP_UP), responseFor(page, DELETE_ACCOUNT),
    stepUp.getByRole("button", { name: "Confirm", exact: true }).click(),
  ]);
  await expectScope(verified, subject.userId, householdId);
  expect(verified.status()).toBe(200);
  await expectScope(erased, subject.userId, householdId);
  expect(erased.status()).toBe(200);
  await expect(page).toHaveURL(/\/login$/);
  expect(answerOf(STEP_UP)).toMatchObject({ success: true });
  expect(answerOf(DELETE_ACCOUNT)).toMatchObject({ success: true, data: null, meta: { message: "Account permanently deleted" } });
  expect(await sessionStatus(page)).toEqual({ state: "anonymous" });
}

async function expectSignInRefused(page: Page, subject: Subject) {
  await page.getByLabel(/email/i).fill(subject.email);
  await page.getByPlaceholder(/enter your password/i).fill(subject.password);
  const [login] = await Promise.all([
    responseFor(page, "/api/auth/login"), page.getByRole("button", { name: /sign in/i }).click(),
  ]);
  expect(login.status()).toBe(401);
  expect(await login.json()).toMatchObject({ success: false, error: { code: "INVALID_CREDENTIALS" } });
  await expect(page).toHaveURL(/\/login$/);
  expect(await sessionStatus(page)).toEqual({ state: "anonymous" });
}

async function expectErasureStored(subject: Subject, householdId: string | null) {
  const stored = await withFixtureClient(async client => ({
    users: (await client.query(`SELECT id, username, email, email_verified, full_name, display_name,
      erased_at IS NOT NULL AS erased, password_hash LIKE '!erased!%' AS credentials_erased
      FROM users WHERE id=$1`, [subject.userId])).rows,
    oldEmail: (await client.query("SELECT id FROM users WHERE lower(email)=lower($1)", [subject.email])).rows,
    memberships: (await client.query("SELECT id FROM household_members WHERE user_id=$1", [subject.userId])).rows,
    displaySettings: (await client.query("SELECT user_id FROM user_display_settings WHERE user_id=$1", [subject.userId])).rows,
    audit: (await client.query(`SELECT user_id, household_id, entity_id, details FROM audit_logs
      WHERE entity_type='user_account' AND action='DELETE' AND entity_id=$1`, [subject.userId])).rows,
  }));
  expect(stored.users).toMatchObject([{
    id: subject.userId, username: expect.stringMatching(/^deleted_[0-9a-f-]+$/),
    email_verified: false, full_name: null, display_name: null, erased: true, credentials_erased: true,
  }]);
  expect(stored.users[0].email).toBe(`${stored.users[0].username}@deleted.invalid`);
  expect(stored.oldEmail).toEqual([]);
  expect(stored.memberships).toEqual([]);
  expect(stored.displaySettings).toEqual([]);
  expect(stored.audit).toEqual([{
    user_id: subject.userId, household_id: null, entity_id: subject.userId,
    details: { reason: "right_to_erasure", erasedHouseholdId: householdId, householdDeleted: false, ownerSuccessorUserId: null },
  }]);
}

async function storedHousehold(householdId: string) {
  return withFixtureClient(async client => ({
    household: (await client.query("SELECT id, name, currency FROM households WHERE id=$1", [householdId])).rows,
    categories: (await client.query("SELECT id, group_id, name FROM categories WHERE household_id=$1 ORDER BY id", [householdId])).rows,
    accounts: (await client.query(`SELECT id, household_id, owner_user_id, name, type, currency, is_private,
      initial_balance::text, balance::text, deleted_at FROM accounts WHERE household_id=$1 ORDER BY id`, [householdId])).rows,
    transactions: (await client.query(`SELECT id, household_id, account_id, category_id, owner_user_id, is_private,
      name, amount::text, currency, type, date::text FROM transactions WHERE household_id=$1 ORDER BY id`, [householdId])).rows,
  }));
}

test("a verified household-free user erases their account from personal Security settings", async ({ page }) => {
  const subject = await createCompletionFixture();
  // As in R02, detach the verified synthetic subject before sign-in to exercise the personal shell.
  const detached = await withFixtureClient(client => client.query(
    "DELETE FROM household_members WHERE household_id=$1 AND user_id=$2 AND role='owner'", [subject.householdId, subject.userId]));
  expect(detached.rowCount).toBe(1);
  const formerHousehold = await storedHousehold(subject.householdId);
  expect(formerHousehold.household).toMatchObject([{ id: subject.householdId, currency: "ZMW" }]);

  await signInAs(page, subject);
  const signedIn = await sessionStatus(page);
  expect(signedIn).toMatchObject({ state: "verified_without_household", subject: { id: subject.userId } });
  expect(signedIn).not.toHaveProperty("household");
  await page.getByRole("navigation", { name: "Personal settings", exact: true })
    .getByRole("link", { name: "Security", exact: true }).click();
  await expect(page).toHaveURL(/\/settings\/security$/);

  await eraseFromSecurity(page, subject, null);
  await expectErasureStored(subject, null);
  expect(await storedHousehold(subject.householdId)).toEqual(formerHousehold);
  await expectSignInRefused(page, subject);
});

async function seedSharedHousehold(owner: CompletionFixture) {
  const userId = randomUUID();
  const email = `erasure-member-${userId}@example.invalid`;
  const member = { ...owner, userId, email };
  const accountId = randomUUID(), transactionId = randomUUID();
  await withFixtureClient(async client => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO users (id, username, email, password_hash, full_name, display_name, timezone, email_verified)
        SELECT $1,$2,$3,password_hash,'Synthetic Erasure Member','Synthetic Erasure Member',timezone,true FROM users WHERE id=$4`,
      [userId, `erasure-member-${userId}`, email, owner.userId]);
      await client.query("INSERT INTO household_members (household_id,user_id,role) VALUES ($1,$2,'member')", [owner.householdId, userId]);
      await client.query("INSERT INTO user_display_settings (user_id) VALUES ($1)", [userId]);
      await client.query(`INSERT INTO accounts (id, household_id, name, type, initial_balance, balance, currency, is_private, owner_user_id)
        VALUES ($1,$2,$3,'checking',500,485.75,'ZMW',false,NULL)`, [accountId, owner.householdId, SHARED_ACCOUNT]);
      await client.query(`INSERT INTO transactions (id, household_id, account_id, category_id, owner_user_id, is_private,
        name, amount, currency, type, date) VALUES ($1,$2,$3,$4,NULL,false,$5,14.25,'ZMW','expense',CURRENT_DATE)`,
      [transactionId, owner.householdId, accountId, owner.expenseCategoryId, SHARED_EXPENSE]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return { member, accountId, transactionId };
}

test("a shared household member erases their account while the owner keeps the shared ledger", async ({ page, browser, baseURL }) => {
  test.setTimeout(90_000);
  const owner = await createCompletionFixture();
  const { householdId } = owner;
  const { member, accountId, transactionId } = await seedSharedHousehold(owner);
  const before = await storedHousehold(householdId);
  expect(before.household).toMatchObject([{ id: householdId, currency: "ZMW" }]);
  expect(before.accounts).toMatchObject([{
    id: accountId, name: SHARED_ACCOUNT, initial_balance: "500.00", balance: "485.75", currency: "ZMW", is_private: false, owner_user_id: null,
  }]);
  expect(before.transactions).toMatchObject([{
    id: transactionId, account_id: accountId, category_id: owner.expenseCategoryId,
    name: SHARED_EXPENSE, amount: "14.25", currency: "ZMW", type: "expense", is_private: false, owner_user_id: null,
  }]);

  const ownerContext = await browser.newContext({ baseURL, timezoneId: "Africa/Lusaka" });
  try {
    const ownerPage = await ownerContext.newPage();
    await signInAs(ownerPage, owner);
    const ownerSession = { state: "ready", subject: { id: owner.userId, email: owner.email }, household: { id: householdId, role: "owner" } };
    expect(await sessionStatus(ownerPage)).toMatchObject(ownerSession);

    await signInAs(page, member);
    expect(await sessionStatus(page)).toMatchObject({
      state: "ready", subject: { id: member.userId }, household: { id: householdId, role: "member" },
    });
    await page.goto("/settings/security");
    await eraseFromSecurity(page, member, householdId);
    await expectErasureStored(member, householdId);

    expect(await storedHousehold(householdId)).toEqual(before);
    const remaining = await withFixtureClient(client => client.query(`SELECT hm.user_id, hm.role, u.email, u.erased_at
      FROM household_members hm JOIN users u ON u.id=hm.user_id WHERE hm.household_id=$1`, [householdId]));
    expect(remaining.rows).toEqual([{ user_id: owner.userId, role: "owner", email: owner.email, erased_at: null }]);
    expect(await sessionStatus(ownerPage)).toMatchObject(ownerSession);
    const [transactions] = await Promise.all([
      responseFor(ownerPage, "/api/transactions?limit=50", "GET"), ownerPage.goto("/transactions"),
    ]);
    await expectScope(transactions, owner.userId, householdId);
    expect(transactions.status()).toBe(200);
    expect(await transactions.json()).toMatchObject({ success: true, data: [{ id: transactionId, accountId, name: SHARED_EXPENSE }] });
    await expect(ownerPage.getByRole("button", { name: new RegExp(`^View ${SHARED_EXPENSE}, `) })).toBeVisible();
    await expectSignInRefused(page, member);
  } finally {
    await ownerContext.close();
  }
});
