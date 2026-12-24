import { randomUUID } from "node:crypto";
import type { Request, Response } from "@playwright/test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, test, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { moneyValue, renderedMoney } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { responseValue, shownText } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { ledgerRequest } from "./utils/write-ledger";

const ACCOUNT = "Synthetic shared market cash";
const CACHED = "Synthetic pantry receipt";
const MERCHANT = "Synthetic Cedar Market";
const AMOUNT = "42.75";
const FIRST_LIST = "/api/transactions?limit=50";
// The mounted infinite list inherits DATA_STALE_TIME_MS from queryClient.ts.
const LIST_STALE_TIME_MS = 30_000;
const CREATE: SubmitStep = { name: "shared-transaction", method: "POST", path: "/api/transactions",
  corruptField: "amount", bindField: "accountId" };

type TransactionWire = { id: string; name: string; accountId: string; categoryId: string; ownerUserId: string | null;
  isPrivate: boolean; type: string; amount: unknown };

function fixtureMemberEmail(userId: string) {
  return `new28-member-${userId}@example.invalid`;
}

async function seedHousehold(fixture?: { owner: CompletionFixture; memberId: string }) {
  const owner = fixture?.owner ?? await createCompletionFixture();
  const userId = fixture?.memberId ?? randomUUID();
  const member = { ...owner, userId, email: fixtureMemberEmail(userId) };
  const accountId = randomUUID(), cachedId = randomUUID();
  await withFixtureClient(async client => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO users (id, username, email, password_hash, timezone, email_verified)
        SELECT $1, $2, $3, password_hash, timezone, true FROM users WHERE id=$4`,
      [member.userId, `new28-member-${member.userId}`, member.email, owner.userId]);
      await client.query("INSERT INTO household_members (household_id,user_id,role) VALUES ($1,$2,'member')",
        [owner.householdId, member.userId]);
      await client.query("INSERT INTO user_display_settings (user_id) VALUES ($1)", [member.userId]);
      await client.query(`INSERT INTO accounts (id, household_id, name, type, initial_balance, balance, currency, is_private, owner_user_id)
        VALUES ($1,$2,$3,'checking',500,485.75,'ZMW',false,NULL)`, [accountId, owner.householdId, ACCOUNT]);
      await client.query(`INSERT INTO transactions (id, household_id, account_id, category_id, owner_user_id, is_private,
        name, amount, currency, type, date) VALUES ($1,$2,$3,$4,NULL,false,$5,14.25,'ZMW','expense',CURRENT_DATE)`,
      [cachedId, owner.householdId, accountId, owner.expenseCategoryId, CACHED]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
  return { owner, member, accountId, cachedId };
}

async function expectScope(request: Request, userId: string, householdId: string) {
  expect(await request.headerValue("x-capital-subject")).toBe(userId);
  expect(await request.headerValue("x-capital-household")).toBe(householdId);
}

async function signedList(response: Response, userId: string, householdId: string): Promise<TransactionWire[]> {
  expect(response.status()).toBe(200);
  await expectScope(response.request(), userId, householdId);
  const body = await response.json() as { success: boolean; data: TransactionWire[] };
  expect(body.success).toBe(true);
  return body.data;
}

const renderedRow = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^View ${name}, `) });

testWithMutants("a Shared expense persists with no owner and reaches a cached household member on remount",
  { corrupt: [CREATE] }, async (page, _request, browser) => {
    const { owner, member, accountId, cachedId } = await seedHousehold();
    const { householdId, expenseCategoryId } = owner;
    const origin = test.info().project.use.baseURL;
    if (!origin) throw new Error("NEW-28 requires the protected completion browser origin");
    const memberContext = await browser.newContext({ baseURL: origin, timezoneId: "Africa/Lusaka" });
    try {
      await signInAs(page, owner);
      await page.goto("/transactions");
      const peer = await memberContext.newPage();
      await signInAs(peer, member);
      // Freeze Date after sign-in, keeping browser timers and the server clock real.
      const cachedAt = await peer.evaluate(() => Date.now());
      await peer.clock.setFixedTime(cachedAt);
      const isList = (request: Request) => request.method() === "GET" && request.url() === new URL(FIRST_LIST, origin).href;
      const reads: Request[] = [];
      peer.on("request", request => { if (isList(request)) reads.push(request); });
      const [primed] = await Promise.all([
        peer.waitForResponse(response => isList(response.request())), peer.goto("/transactions"),
      ]);
      expect((await signedList(primed, member.userId, householdId)).map(row => row.id)).toEqual([cachedId]);
      await expect(renderedRow(peer, CACHED)).toBeVisible();
      const peerNewRow = renderedRow(peer, MERCHANT);
      await expect(peerNewRow).toHaveCount(0);
      const primedReadCount = reads.length;
      expect(primedReadCount).toBeGreaterThan(0);
      const documentTimeOrigin = await peer.evaluate(() => performance.timeOrigin);
      const documentRequests: string[] = [];
      peer.on("request", request => { if (request.resourceType() === "document") documentRequests.push(request.url()); });

      await page.getByRole("button", { name: "Add Transaction", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "Add Transaction", exact: true });
      await dialog.getByRole("button", { name: "DEBIT (Expense)", exact: true }).click();
      await dialog.getByPlaceholder("0.00", { exact: true }).fill(AMOUNT);
      await dialog.getByRole("combobox", { name: "Account", exact: true }).click();
      await page.getByRole("option", { name: ACCOUNT, exact: true }).click();
      await dialog.getByRole("combobox", { name: "Category", exact: true }).click();
      await page.getByRole("option", { name: "Golden Expense", exact: true }).click();
      await dialog.getByRole("combobox").filter({ hasText: "Select merchant" }).click();
      const merchantSearch = page.getByPlaceholder("Search merchants...", { exact: true });
      await merchantSearch.fill(MERCHANT);
      await merchantSearch.press("Escape");
      const ownerControl = dialog.getByRole("combobox", { name: "Owner", exact: true });
      await ownerControl.click();
      await page.getByRole("option").filter({ has: page.getByText("Me", { exact: true }) }).click();
      await expect(ownerControl).toContainText("Me");
      await ownerControl.click();
      await page.getByRole("option", { name: "Shared (Household)", exact: true }).click();
      await expect(ownerControl).toContainText("Shared (Household)");

      const posted = await submitStep(page, CREATE,
        () => dialog.getByRole("button", { name: "Add Transaction", exact: true }).click(), { bound: accountId });
      expect(posted.status()).toBe(201);
      await expectScope(posted.request(), owner.userId, householdId);
      expect(Boolean(await posted.request().headerValue("x-csrf-token"))).toBe(true);
      const expected = { accountId, categoryId: expenseCategoryId, ownerUserId: null, isPrivate: false, type: "expense" };
      expect(posted.request().postDataJSON()).toMatchObject({ ...expected, amount: { currency: "ZMW" } });
      const reply = await posted.json() as { success: boolean; data: TransactionWire };
      expect(reply.success).toBe(true);
      const created = reply.data;
      expect(created).toMatchObject({ ...expected, name: MERCHANT });
      await expect(dialog).toBeHidden();

      const { rows } = await withFixtureClient(client => client.query<{ id: string; owner_user_id: string | null;
        account_id: string; household_id: string; category_id: string; is_private: boolean; name: string;
        amount: string; currency: string; type: string;
      }>(`SELECT t.id,t.owner_user_id,t.account_id,t.household_id,t.category_id,t.is_private,t.name,
          t.amount::text,t.currency,t.type
        FROM transactions t JOIN accounts a ON a.id=t.account_id AND a.household_id=t.household_id
        WHERE t.id=$1 AND t.household_id=$2 AND t.account_id=$3 AND a.owner_user_id IS NULL AND a.is_private=false`,
      [created.id, householdId, accountId]));
      expect(rows).toHaveLength(1);
      const stored = rows[0];
      expect(stored).toMatchObject({ id: created.id, owner_user_id: null, account_id: accountId, household_id: householdId,
        category_id: expenseCategoryId, is_private: false, name: MERCHANT, type: "expense" });

      // The committed write in the separate browser leaves this peer's warmed list unchanged.
      await expect(renderedRow(peer, CACHED)).toBeVisible();
      await expect(peerNewRow).toHaveCount(0);
      expect(reads).toHaveLength(primedReadCount);
      const nav = peer.getByRole("navigation", { name: "Application navigation" });
      await nav.getByRole("link", { name: "Accounts", exact: true }).click();
      await expect(peer).toHaveURL("/accounts");
      await expect(peer.getByRole("heading", { name: "Transactions", level: 1, exact: true })).toHaveCount(0);
      await peer.clock.setFixedTime(cachedAt + LIST_STALE_TIME_MS + 1);
      const [fresh] = await Promise.all([
        peer.waitForResponse(response => isList(response.request())),
        nav.getByRole("link", { name: "Transactions", exact: true }).click(),
      ]);
      await expect(peer).toHaveURL("/transactions");
      const memberRows = await signedList(fresh, member.userId, householdId);
      expect(memberRows.map(row => row.id).sort()).toEqual([cachedId, created.id].sort());
      const memberRow = memberRows.find(row => row.id === created.id);
      expect(memberRow).toMatchObject({ ...expected, name: MERCHANT });
      expect(fresh.request()).not.toBe(primed.request());
      expect(await peer.evaluate(() => performance.timeOrigin)).toBe(documentTimeOrigin);
      expect(documentRequests).toEqual([]);
      await expect(peerNewRow).toHaveCount(1);
      await expect(peerNewRow.getByText("Golden Expense", { exact: true })).toBeVisible();
      await readBack(CREATE, moneyValue(AMOUNT, "ZMW"), {
        post: async () => responseValue(created.amount, "amount"),
        memberList: async () => responseValue(memberRow?.amount, "amount"),
        db: async () => moneyValue(stored.amount, stored.currency),
        row: async () => renderedMoney(await shownText(peerNewRow.getByTestId("transaction-amount"))),
      });
    } finally {
      await memberContext.close();
    }
  });

const PICKER_ACCOUNTS = "/api/accounts";
const PICKER_CATEGORIES = "/api/categories";
// useAccounts and useCategories set 30s and 60s stale times, respectively.
const PICKER_STALE_TIME_MS = 60_000;

type PickerChoice = { id: string; name: string };
type PickerAccount = PickerChoice & { householdId: string; ownerUserId: string | null; isPrivate: boolean };
type PickerCategory = PickerChoice & { householdId: string; groupId: string; isArchived: boolean };
type PickerCategories = {
  categories: PickerCategory[];
  groups: Array<PickerChoice & { householdId: string; type: string }>;
};

function pickerRead(page: Page, origin: string, path: string) {
  return page.waitForResponse(response =>
    response.request().method() === "GET" && response.url() === new URL(path, origin).href);
}

async function pickerData<T>(response: Pick<Response, "status" | "json">, status = 200): Promise<T> {
  expect(response.status()).toBe(status);
  const body = await response.json() as { success: boolean; data: T };
  expect(body.success).toBe(true);
  return body.data;
}

async function checkExpensePickers(page: Page, choices: {
  account: PickerChoice; category: PickerChoice;
  newAccountName: string; newCategoryName: string;
  incoming?: { account: PickerChoice; category: PickerChoice };
}) {
  await page.getByRole("button", { name: "Add Transaction", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Add Transaction", exact: true });
  await dialog.getByRole("button", { name: "DEBIT (Expense)", exact: true }).click();
  const fields = [
    ["Account", choices.account, choices.newAccountName, choices.incoming?.account],
    ["Category", choices.category, choices.newCategoryName, choices.incoming?.category],
  ] as const;
  for (const [label, existing, incomingName, incoming] of fields) {
    const control = dialog.getByRole("combobox", { name: label, exact: true });
    await control.click();
    const options = page.getByRole("listbox");
    await expect(options.getByRole("option", { name: existing.name, exact: true })).toBeVisible();
    if (!incoming) await expect(options.getByRole("option", { name: incomingName, exact: true })).toHaveCount(0);
    const selected = incoming ?? existing;
    await options.getByRole("option", { name: selected.name, exact: true }).click();
    await expect(control).toHaveText(selected.name);
    // Radix mirrors the selected form value to a native select.
    await expect(dialog.locator(`select[aria-hidden="true"] option:checked[value="${selected.id}"]`)).toHaveText(selected.name);
  }
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(dialog).toBeHidden();
}

async function removePickerHousehold(owner: CompletionFixture, memberId: string, memberSeeded: boolean) {
  const fixtureIds = [owner.userId, memberId];
  await withFixtureClient(async client => {
    await client.query("BEGIN");
    try {
      // GuardedSessionStore.set locks the user before touching session rows.
      const { rows: lockedUsers } = await client.query<{ id: string; email: string }>(
        "SELECT id,email FROM users WHERE id=ANY($1::uuid[]) ORDER BY id FOR UPDATE", [fixtureIds]);
      const { rows: memberships } = await client.query<{ user_id: string; household_id: string; role: string }>(
        "SELECT user_id,household_id,role FROM household_members WHERE user_id=ANY($1::uuid[]) OR household_id=$2",
        [fixtureIds, owner.householdId]);
      // The owner seed commits atomically. A failed member seed may leave no member to clean up.
      const expected = [{ id: owner.userId, email: owner.email, role: "owner" }];
      if (memberSeeded || lockedUsers.some(user => user.id === memberId)) {
        expected.push({ id: memberId, email: fixtureMemberEmail(memberId), role: "member" });
      }
      const matches = lockedUsers.length === expected.length && memberships.length === expected.length &&
        expected.every(({ id, email, role }) =>
          lockedUsers.some(user => user.id === id && user.email === email) &&
          memberships.some(row => row.user_id === id && row.household_id === owner.householdId && row.role === role));
      if (!matches) throw new Error("NEW-28 cleanup requires the seeded fixture identities and household memberships");
      const users = expected.map(user => user.id);
      await client.query("DELETE FROM outbox_events WHERE household_id=$1 OR payload->>'userId'=ANY($2::text[])",
        [owner.householdId, users]);
      await client.query("DELETE FROM audit_logs WHERE household_id=$1 OR user_id=ANY($2::uuid[])", [owner.householdId, users]);
      await client.query("DELETE FROM security_audit_logs WHERE user_id=ANY($1::uuid[]) OR target_user_id=ANY($1::uuid[])", [users]);
      await client.query(`DELETE FROM "session" WHERE sess->>'userId'=ANY($1::text[])
        OR sess->>'mfaPendingUserId'=ANY($1::text[])`, [users]);
      await client.query("DELETE FROM households WHERE id=$1", [owner.householdId]);
      await client.query("DELETE FROM users WHERE id=ANY($1::uuid[])", [users]);
      await client.query("COMMIT");
    } catch (error) { await client.query("ROLLBACK"); throw error; }
  });
}

test("a member's stale Add Transaction pickers show a new shared account and expense category on remount", async ({ page, browser }) => {
  const origin = test.info().project.use.baseURL;
  if (!origin) throw new Error("NEW-28 requires the protected completion browser origin");
  const owner = await createCompletionFixture();
  const memberId = randomUUID();
  const suffix = randomUUID().slice(0, 8);
  const newAccountName = `Synthetic picker account ${suffix}`;
  const newCategoryName = `Synthetic picker expense ${suffix}`;
  const { householdId } = owner;
  let memberSeeded = false;
  try {
    const { member, accountId } = await seedHousehold({ owner, memberId });
    memberSeeded = true;
    const memberContext = await browser.newContext({ baseURL: origin, timezoneId: "Africa/Lusaka" });
    try {
      await signInAs(page, owner);
      const peer = await memberContext.newPage();
      await signInAs(peer, member);
      const cachedAt = await peer.evaluate(() => Date.now());
      await peer.clock.setFixedTime(cachedAt);
      // Signing in ends on the dashboard, which reads the same accounts. Leave it first, or the
      // picker read can match the dashboard's reply, whose body is gone once the page changes.
      await peer.goto("about:blank");
      const [primedAccounts, primedCategories] = await Promise.all([
        pickerRead(peer, origin, PICKER_ACCOUNTS),
        pickerRead(peer, origin, PICKER_CATEGORIES),
        peer.goto("/transactions"),
      ]);
      await expectScope(primedAccounts.request(), memberId, householdId);
      await expectScope(primedCategories.request(), memberId, householdId);
      const beforeAccounts = await pickerData<PickerAccount[]>(primedAccounts);
      const beforeCategories = await pickerData<PickerCategories>(primedCategories);
      const group = beforeCategories.groups.find(row =>
        row.householdId === householdId && row.name === "Golden expenses" && row.type === "expenses");
      if (!group) throw new Error("Signed picker read did not return the seeded expense group");
      const account = { id: accountId, name: ACCOUNT, householdId, ownerUserId: null, isPrivate: false };
      const category = { id: owner.expenseCategoryId, name: "Golden Expense", householdId, groupId: group.id, isArchived: false };
      expect(beforeAccounts).toContainEqual(expect.objectContaining(account));
      expect(beforeCategories.categories).toContainEqual(expect.objectContaining(category));
      expect(beforeAccounts.some(row => row.name === newAccountName)).toBe(false);
      expect(beforeCategories.categories.some(row => row.name === newCategoryName)).toBe(false);
      const choices = { account, category, newAccountName, newCategoryName };

      const documentTimeOrigin = await peer.evaluate(() => performance.timeOrigin);
      const documentRequests: string[] = [];
      const transactionWrites: Request[] = [];
      peer.on("request", request => {
        if (request.resourceType() === "document") documentRequests.push(request.url());
        if (request.method() === "POST" && new URL(request.url()).pathname === "/api/transactions") transactionWrites.push(request);
      });

      await checkExpensePickers(peer, choices);
      expect(await peer.evaluate(() => Date.now())).toBe(cachedAt);

      // Setup writes use the real owner cookie, CSRF token and household preconditions.
      const headers = { "x-capital-subject": owner.userId, "x-capital-household": householdId };
      const csrf = await page.request.get("/api/csrf-token", { headers, maxRedirects: 0 });
      expect(csrf.status()).toBe(200);
      const { csrfToken } = await csrf.json() as { csrfToken: string };
      expect(csrfToken).toBeTruthy();
      const writer = ledgerRequest(page.request);
      const writeHeaders = { ...headers, "x-csrf-token": csrfToken };
      const createdAccount = await pickerData<PickerAccount>(await writer.post(PICKER_ACCOUNTS, {
        headers: writeHeaders,
        data: { name: newAccountName, type: "checking", currency: "ZMW", initialBalance: "0.00", ownerUserId: null, isPrivate: false },
      }), 201);
      const { category: createdCategory } = await pickerData<{ category: PickerCategory }>(await writer.post(PICKER_CATEGORIES, {
        headers: writeHeaders, data: { name: newCategoryName, groupId: group.id },
      }), 201);
      expect(createdAccount.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(createdCategory.id).toMatch(/^[0-9a-f-]{36}$/i);
      expect(createdAccount.id).not.toBe(account.id);
      expect(createdCategory.id).not.toBe(category.id);
      const expectedAccount = { ...account, id: createdAccount.id, name: newAccountName };
      const expectedCategory = { ...category, id: createdCategory.id, name: newCategoryName };
      expect(createdAccount).toMatchObject(expectedAccount);
      expect(createdCategory).toMatchObject(expectedCategory);
      const [ownerAccount, ownerCategory] = await Promise.all([
        page.request.get(`${PICKER_ACCOUNTS}/${createdAccount.id}`, { headers, maxRedirects: 0 }),
        page.request.get(`${PICKER_CATEGORIES}/${createdCategory.id}`, { headers, maxRedirects: 0 }),
      ]);
      expect(await pickerData<PickerAccount>(ownerAccount)).toMatchObject(expectedAccount);
      expect((await pickerData<{ category: PickerCategory }>(ownerCategory)).category).toMatchObject(expectedCategory);

      const nav = peer.getByRole("navigation", { name: "Application navigation" });
      await nav.getByRole("link", { name: "Accounts", exact: true }).click();
      await expect(peer).toHaveURL("/accounts");
      await expect(peer.getByRole("heading", { name: "Transactions", level: 1, exact: true })).toHaveCount(0);
      const staleAt = cachedAt + PICKER_STALE_TIME_MS + 1;
      await peer.clock.setFixedTime(staleAt);
      expect(await peer.evaluate(() => Date.now())).toBe(staleAt);
      const [refreshedAccounts, refreshedCategories] = await Promise.all([
        pickerRead(peer, origin, PICKER_ACCOUNTS),
        pickerRead(peer, origin, PICKER_CATEGORIES),
        nav.getByRole("link", { name: "Transactions", exact: true }).click(),
      ]);
      await expect(peer).toHaveURL("/transactions");
      await expectScope(refreshedAccounts.request(), memberId, householdId);
      await expectScope(refreshedCategories.request(), memberId, householdId);
      const afterAccounts = await pickerData<PickerAccount[]>(refreshedAccounts);
      const afterCategories = await pickerData<PickerCategories>(refreshedCategories);
      expect(afterAccounts).toEqual(expect.arrayContaining([account, expectedAccount].map(row => expect.objectContaining(row))));
      expect(afterCategories.categories).toEqual(expect.arrayContaining([category, expectedCategory].map(row => expect.objectContaining(row))));
      await checkExpensePickers(peer, { ...choices, incoming: { account: expectedAccount, category: expectedCategory } });
      expect(await peer.evaluate(() => performance.timeOrigin)).toBe(documentTimeOrigin);
      expect(documentRequests).toEqual([]);
      expect(transactionWrites).toEqual([]);
    } finally { await memberContext.close(); }
  } finally {
    try { await page.close(); }
    finally { await removePickerHousehold(owner, memberId, memberSeeded); }
  }
});
