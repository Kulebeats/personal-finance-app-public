import { randomUUID } from "node:crypto";
import type { Request, Response } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, test, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { moneyValue, renderedMoney } from "./utils/money-value";
import { testWithMutants } from "./utils/mutants";
import { responseValue, shownText } from "./utils/observe";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";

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

async function seedHousehold() {
  const owner = await createCompletionFixture();
  const userId = randomUUID();
  const member = { ...owner, userId, email: `new28-member-${userId}@example.invalid` };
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
