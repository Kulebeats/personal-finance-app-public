import { randomUUID } from "node:crypto";
import type { Response } from "@playwright/test";
import type { HouseholdMemberDto } from "../shared/household-members";
import type { SavedViewResponse } from "../shared/saved-views";
import { expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { signInAs } from "./utils/fixture-session";
import { readBack, submitForData, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { responseValue, storedValue } from "./utils/observe";

/** The dialog's create write; its corrupt mutant stores a different view name (QA-01, scripts/e2e-mutation-check.mjs). */
const CREATE_VIEW: SubmitStep = { name: "shared-view", method: "POST", path: "/api/settings/saved-views", corruptField: "name" };
const VIEW_NAME = "AH13 groceries";
const PEER_NAME = "Synthetic AH13 member";
const SEARCH = "ah13-market";
const MATCH = `Synthetic ${SEARCH} groceries`;
const NONMATCH = "Synthetic garden supplies";
const PRIVATE_MATCH = `Synthetic ${SEARCH} private groceries`;
const TRANSACTIONS_LIST = "/api/transactions?limit=50";

async function seedPeerAndTransactions(owner: CompletionFixture) {
  const memberId = randomUUID();
  const username = `ah13-member-${memberId}`;
  const member = { ...owner, userId: memberId, email: `${username}@example.invalid` };
  const accountId = randomUUID();
  const matchId = randomUUID();
  const nonmatchId = randomUUID();
  const privateId = randomUUID();
  await withFixtureClient(async (client) => {
    await client.query("BEGIN");
    try {
      await client.query(`INSERT INTO users (id, username, email, password_hash, full_name, display_name, timezone, email_verified)
        SELECT $1, $2, $3, password_hash, $4, $4, timezone, true FROM users WHERE id=$5`,
      [member.userId, username, member.email, PEER_NAME, owner.userId]);
      await client.query("INSERT INTO household_members (household_id, user_id, role) VALUES ($1,$2,'member')",
        [owner.householdId, member.userId]);
      await client.query("INSERT INTO user_display_settings (user_id) VALUES ($1)", [member.userId]);
      await client.query(`INSERT INTO accounts (id, household_id, name, type, initial_balance, balance, currency, is_private)
        VALUES ($1,$2,'Synthetic AH13 checking','checking',500,445,'ZMW',false)`, [accountId, owner.householdId]);
      // All three expenses use one shared account. The private match differs in transaction visibility.
      await client.query(`INSERT INTO transactions (id, household_id, account_id, category_id, owner_user_id, is_private,
        name, amount, currency, type, date) VALUES
        ($1,$2,$3,$4,NULL,false,$5,14.25,'ZMW','expense',CURRENT_DATE),
        ($6,$2,$3,$4,NULL,false,$7,19.75,'ZMW','expense',CURRENT_DATE),
        ($8,$2,$3,$4,$9,true,$10,21.00,'ZMW','expense',CURRENT_DATE)`,
      [matchId, owner.householdId, accountId, owner.expenseCategoryId, MATCH, nonmatchId, NONMATCH,
        privateId, owner.userId, PRIVATE_MATCH]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  return { member, matchId, nonmatchId, privateId };
}

function waitForGet(page: Page, path: string) {
  const url = new URL(path, page.url()).href;
  return page.waitForResponse((response) => response.request().method() === "GET" && response.url() === url);
}

async function signedData<T>(response: Response, actor: CompletionFixture): Promise<T> {
  expect(response.status()).toBe(200);
  expect(await response.request().headerValue("x-capital-subject")).toBe(actor.userId);
  expect(await response.request().headerValue("x-capital-household")).toBe(actor.householdId);
  const body = await response.json() as { success: boolean; data: T };
  expect(body.success).toBe(true);
  return body.data;
}

async function transactionIds(response: Response, actor: CompletionFixture) {
  return (await signedData<{ id: string }[]>(response, actor)).map(({ id }) => id).sort();
}

const transactionRow = (page: Page, name: string) => page.getByRole("button", { name: new RegExp(`^View ${name}, `) });

/**
 * AH-13: the old Premium panel is gone and "shared views" is a real feature. An
 * owner saves a filter in Settings > Members. After reload the owner can apply
 * it, and a signed peer can apply the same filter to their own visible rows.
 */
testWithMutants("an owner saves a shared view that persists and applies to Transactions", { corrupt: [CREATE_VIEW] }, async (page, _request, browser) => {
  const fixture = await createCompletionFixture();
  await signInAs(page, fixture);

  await page.goto("/settings/members");
  await expect(page.getByText("Shared views", { exact: true }).first()).toBeVisible();
  await expect(page.locator("body")).not.toContainText(/premium|upgrade|your plan|unlimited|advisor access/i);

  await page.getByRole("button", { name: "New view", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "New shared view" });
  await dialog.getByLabel("Name", { exact: true }).fill(VIEW_NAME);
  await dialog.getByLabel("Search text", { exact: true }).fill(SEARCH);
  const saved = await submitForData<{ id: string; name: unknown }>(page, CREATE_VIEW,
    () => dialog.getByRole("button", { name: "Save view", exact: true }).click());
  // The stored name, before the list and Apply checks below, which a wrong name would also fail.
  await readBack(CREATE_VIEW, VIEW_NAME, {
    created: async () => responseValue(saved.name, "name"),
    db: () => storedValue("SELECT name AS value FROM household_saved_views WHERE id=$1 AND household_id=$2", [saved.id, fixture.householdId]),
  });
  await expect(dialog).toBeHidden();

  const list = page.getByRole("list", { name: "Shared views" });
  await expect(list.getByText("AH13 groceries", { exact: true })).toBeVisible();

  await page.reload();
  await expect(page.getByRole("list", { name: "Shared views" }).getByText("AH13 groceries", { exact: true })).toBeVisible();

  const { member, matchId, nonmatchId, privateId } = await seedPeerAndTransactions(fixture);
  // The browser URL uses q, while the Transactions list request uses search.
  const filteredList = `${TRANSACTIONS_LIST}&search=${SEARCH}`;
  const [ownerFiltered] = await Promise.all([
    waitForGet(page, filteredList),
    page.getByRole("button", { name: "Apply AH13 groceries", exact: true }).click(),
  ]);
  await expect(page).toHaveURL(/\/transactions\?(?:.*&)?q=ah13-market(?:&|$)/);
  expect(await transactionIds(ownerFiltered, fixture)).toEqual([matchId, privateId].sort());
  await expect(transactionRow(page, PRIVATE_MATCH)).toBeVisible();

  const context = await browser.newContext({ baseURL: new URL(page.url()).origin, timezoneId: "Africa/Lusaka" });
  try {
    const peer = await context.newPage();
    await signInAs(peer, member);
    const [unfiltered] = await Promise.all([
      waitForGet(peer, TRANSACTIONS_LIST),
      peer.goto("/transactions"),
    ]);
    expect(await transactionIds(unfiltered, member)).toEqual([matchId, nonmatchId].sort());
    await expect(transactionRow(peer, MATCH)).toBeVisible();
    await expect(transactionRow(peer, NONMATCH)).toBeVisible();
    await expect(transactionRow(peer, PRIVATE_MATCH)).toHaveCount(0);

    const [viewRead, rosterRead] = await Promise.all([
      waitForGet(peer, "/api/settings/saved-views"),
      waitForGet(peer, "/api/household/members"),
      peer.goto("/settings/members"),
    ]);
    const roster = await signedData<{ members: HouseholdMemberDto[] }>(rosterRead, member);
    expect(roster.members).toContainEqual(expect.objectContaining({ userId: member.userId, name: PEER_NAME, role: "member" }));
    const peerLabel = peer.getByText(PEER_NAME, { exact: true }).and(peer.locator("p"));
    await expect(peerLabel.locator("xpath=..").getByText("You", { exact: true })).toBeVisible();
    const views = await signedData<SavedViewResponse[]>(viewRead, member);
    expect(views).toMatchObject([{ id: saved.id, name: VIEW_NAME, createdBy: fixture.userId, restricted: false }]);
    expect(views[0].filter).toEqual({ search: SEARCH });

    const peerViews = peer.getByRole("list", { name: "Shared views" });
    const peerView = peerViews.getByRole("listitem").filter({ has: peer.getByText(VIEW_NAME, { exact: true }) });
    const apply = peerView.getByRole("button", { name: `Apply ${VIEW_NAME}`, exact: true });
    await expect(apply).toBeEnabled();
    await expect(peer.getByRole("button", { name: "New view", exact: true })).toHaveCount(0);
    await expect(peerView.getByRole("button", { name: `Edit ${VIEW_NAME}`, exact: true })).toHaveCount(0);
    await expect(peerView.getByRole("button", { name: `Delete ${VIEW_NAME}`, exact: true })).toHaveCount(0);

    const [peerFiltered] = await Promise.all([waitForGet(peer, filteredList), apply.click()]);
    expect(await transactionIds(peerFiltered, member)).toEqual([matchId]);
    await expect(peer.getByRole("heading", { name: "Transactions", level: 1, exact: true })).toBeVisible();
    await expect(peer.getByRole("textbox", { name: "Search transactions", exact: true })).toHaveValue(SEARCH);
    await expect(transactionRow(peer, MATCH)).toBeVisible();
    await expect(transactionRow(peer, NONMATCH)).toHaveCount(0);
    await expect(transactionRow(peer, PRIVATE_MATCH)).toHaveCount(0);
  } finally {
    await context.close();
  }
});
