/**
 * Goals E2E Tests
 *
 * Exercises the goals feature as it is actually shipped
 * (client/src/pages/Goals.tsx + client/src/features/goals/**):
 * - Viewing the Save Up / Pay Down tabs
 * - Creating a save-up goal through the real wizard (Radix Select, not a
 *   native <select>) and confirming it renders in the list, with its target
 *   amount and currency read back from GET /api/goals and the list row
 *   (QA-01: mutation-checked by scripts/e2e-mutation-check.mjs)
 * - Opening the goal detail dialog and confirming its real tabs
 * - Opening the "Goal accounts" dialog and saving a transfer between two goals
 *
 * The previous version of this file asserted on fictional selectors
 * (`input[name="goalType"]`, `[data-testid="goal-card"]`, "K5,000" text,
 * a debt-payoff creation flow with no matching form, archive/complete
 * lifecycle actions that do not exist, keyboard/ARIA assertions against
 * markup that isn't there) and none of it matched the shipped UI.
 */

import { randomUUID } from "node:crypto";
import type { BrowserContext, Locator, Response } from "@playwright/test";
import { test, expect, type Page } from "./protected-test";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { login } from "./utils/login";
import { selectRadixOption } from "./utils/locators";
import { readBack, submitForData, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";
import { exactKwacha, responseValue, shownText } from "./utils/observe";
import { moneyValue, renderedMoney } from "./utils/money-value";
import { ledgerRequest } from "./utils/write-ledger";

/** The wizard's create write; its corrupt mutant saves a different target amount. */
const CREATE_GOAL: SubmitStep = { name: "goal", method: "POST", path: "/api/goals", corruptField: "targetAmount" };

/** The target amount the wizard enters, and the currency it sends it in (the e2e household is ZMW, e2e/global-setup.ts). */
const TARGET_AMOUNT = "500";
const TARGET_CURRENCY = "ZMW";

interface CreatedGoal { name: string; targetAmount: string; currency: string }

/**
 * Creates a save-up goal through the real wizard and returns what it entered.
 * The wizard is a two-step flow: fill details -> "Continue" -> assignment
 * step (no account assignment required) -> "Create goal". The create POST
 * must answer 201 with a success envelope (submitForData).
 */
async function createSaveUpGoal(page: Page): Promise<CreatedGoal> {
  const goalName = `E2E Save Goal ${Date.now()}`;

  await page.getByRole("button", { name: "New Goal" }).click();
  const dialog = page.getByRole("dialog", { name: /create a goal/i });
  await expect(dialog).toBeVisible();

  await dialog.getByLabel("Goal name").fill(goalName);
  // Default goal type is "other", which requires an extra free-text field.
  // Picking a concrete type keeps the form to the fields under test.
  await selectRadixOption(page, dialog.getByLabel("Goal type"), "Vacation");
  await dialog.getByLabel("Target amount").fill(TARGET_AMOUNT);

  await dialog.getByRole("button", { name: "Continue" }).click();
  await submitForData<unknown>(page, CREATE_GOAL,
    () => dialog.getByRole("button", { name: "Create goal" }).click());

  await expect(dialog).not.toBeVisible();
  return { name: goalName, targetAmount: TARGET_AMOUNT, currency: TARGET_CURRENCY };
}

/** The one goal named `name` in GET /api/goals (V7 envelope, MoneyDto amounts). */
async function listedGoal(page: Page, name: string): Promise<Record<string, unknown>> {
  const response = await page.request.get("/api/goals");
  if (response.status() !== 200) throw new Error(`GET /api/goals returned ${response.status()}`);
  const body: unknown = await response.json();
  if (!body || typeof body !== "object" || !("success" in body) || body.success !== true
    || !("data" in body) || !Array.isArray(body.data)) {
    throw new Error("GET /api/goals is not a success envelope with a goal list");
  }
  const matches = body.data.filter((goal: unknown): goal is Record<string, unknown> =>
    !!goal && typeof goal === "object" && "name" in goal && goal.name === name);
  if (matches.length !== 1) throw new Error(`expected one listed goal named ${JSON.stringify(name)}, found ${matches.length}`);
  return matches[0];
}

/** The goal's list row (GoalListItem, a role="button" card holding its h3). */
const goalRow = (page: Page, name: string) =>
  page.locator('[role="button"]').filter({ has: page.getByRole("heading", { name, level: 3, exact: true }) });

/** The row's target money text ("of K500.00"), as a money value. */
async function shownTarget(page: Page, name: string): Promise<string> {
  const text = await shownText(goalRow(page, name).getByText(/^of /));
  const match = /^of\s+(.+)$/.exec(text.trim());
  if (!match) throw new Error(`target text ${JSON.stringify(text)} is not "of <amount>"`);
  return renderedMoney(match[1]);
}

test.describe("Goals", () => {
  test.beforeEach(async ({ page }) => {
    await login(page);
    await page.goto("/goals");
    await expect(page).toHaveURL(/\/goals/);
  });

  test("displays the Save Up / Pay Down tabs with summary cards", async ({
    page,
  }) => {
    await expect(
      page.getByRole("heading", { name: "Goals", level: 1 }),
    ).toBeVisible();

    await expect(
      page.getByRole("tab", { name: "Save Up" }),
    ).toBeVisible();
    await expect(page.getByRole("tab", { name: "Pay Down" })).toBeVisible();

    // The Save Up tab is selected by default and always renders these
    // summary cards, regardless of whether any goals exist yet.
    await expect(page.getByText("Total Saved")).toBeVisible();
    await expect(page.getByText("Monthly Projection")).toBeVisible();
  });

  test("switching to Pay Down shows the debt summary cards", async ({
    page,
  }) => {
    await page.getByRole("tab", { name: "Pay Down" }).click();

    await expect(page.getByText("Total Debt")).toBeVisible();
    await expect(page.getByText("Monthly Payments")).toBeVisible();
  });

  testWithMutants("creates a save-up goal through the wizard and shows it in the list", { corrupt: [CREATE_GOAL] }, async (page) => {
    // Signed in and on /goals by the describe's beforeEach.
    const created = await createSaveUpGoal(page);

    // The goal name also appears in the success toast ("X has been added."),
    // so scope to the card's own heading rather than a bare text match.
    await expect(
      page.getByRole("heading", { name: created.name, level: 3 }),
    ).toBeVisible();

    // Reload so the row is painted from the server, not the mutation's cache.
    await page.reload();
    await expect(page.getByRole("heading", { name: created.name, level: 3 })).toBeVisible();
    await readBack(CREATE_GOAL, moneyValue(created.targetAmount, created.currency), {
      api: async () => responseValue((await listedGoal(page, created.name)).targetAmount, "targetAmount"),
      ui: () => shownTarget(page, created.name),
    });
    const stored = await listedGoal(page, created.name);
    expect(stored.type).toBe("save_up");
    expect(stored.currency).toBe(created.currency);
  });

  test("opens the goal detail dialog with the real tabs", async ({
    page,
  }) => {
    const { name: goalName } = await createSaveUpGoal(page);

    await page.getByRole("heading", { name: goalName, level: 3 }).click();

    const detailDialog = page.getByRole("dialog", { name: /goal details/i });
    await expect(detailDialog).toBeVisible();
    await expect(
      detailDialog.getByRole("tab", { name: "Overview" }),
    ).toBeVisible();
    await expect(
      detailDialog.getByRole("tab", { name: "Assignments" }),
    ).toBeVisible();
    await expect(
      detailDialog.getByRole("tab", { name: "Transfers" }),
    ).toBeVisible();
    await expect(
      detailDialog.getByRole("tab", { name: "Activity" }),
    ).toBeVisible();
  });

  test("opens the goal accounts dialog", async ({ page }) => {
    await page.getByRole("button", { name: "Goal accounts" }).click();

    await expect(
      page.getByRole("dialog", { name: /edit goal accounts/i }),
    ).toBeVisible();
  });
});

const nativeTarget = { amount: "864.50", currency: "USD" };
const privateContribution = { amount: "172.90", currency: "USD" };
const goalStatus = /^(On track|Behind|At risk|Completed)$/;

async function signInGoalViewer(page: Page, email: string, password: string) {
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(email, { timeout: 30_000 });
  await page.getByPlaceholder(/enter your password/i).fill(password);
  await page.getByRole("button", { name: /sign in/i }).click();
  await expect(page).toHaveURL("/");
}

async function drainGoalViewer(context: BrowserContext) {
  // Close pages under the guard, then let any in-flight login handler finish.
  for (const viewerPage of context.pages()) await viewerPage.close();
  await context.unrouteAll({ behavior: "wait" });
}

async function fundGoalFromPrivateAccount(
  page: Page,
  owner: CompletionFixture,
  goalId: string,
  accountId: string,
  name = "Synthetic private savings",
) {
  const csrf = await page.request.get("/api/csrf-token");
  expect(csrf.status()).toBe(200);
  const { csrfToken } = await csrf.json() as { csrfToken: string };
  const headers = {
    "x-csrf-token": csrfToken,
    "x-capital-subject": owner.userId,
    "x-capital-household": owner.householdId,
  };
  const request = ledgerRequest(page.request);
  const income = await request.post("/api/transactions", { headers, data: {
    accountId, type: "income", name,
    date: new Date().toISOString().slice(0, 10), amount: privateContribution,
  } });
  expect(income.status()).toBe(201);
  const { data: { id: transactionId } } = await income.json() as { data: { id: string } };
  const link = await request.post(`/api/goals/${goalId}/transactions`, {
    headers, data: { transactionId, linkType: "contribution" },
  });
  expect(link.status()).toBe(201);
  expect(await link.json()).toMatchObject({
    success: true, data: { link: { transactionId, goalId, linkType: "contribution" } },
  });
}

const goalRead = (page: Page, path: string) => page.waitForResponse(response => {
  const { pathname, search } = new URL(response.url());
  return response.request().method() === "GET" && pathname + search === path;
});

async function signedGoalData<T>(response: Response, userId: string, householdId: string, status = 200): Promise<T> {
  expect(response.status()).toBe(status);
  expect(response.request().headers()["x-capital-subject"]).toBe(userId);
  expect(response.request().headers()["x-capital-household"]).toBe(householdId);
  const body = await response.json() as { success: boolean; data: T };
  expect(body.success).toBe(true);
  return body.data;
}

test("saves a transfer between goals and reloads both balances and the transfer", async ({ page }) => {
  const owner = await createCompletionFixture();
  const from = { id: randomUUID(), name: "Synthetic source savings", before: "100.00", after: "75.00" };
  const to = { id: randomUUID(), name: "Synthetic destination savings", before: "10.00", after: "35.00" };
  const currency = "ZMW";
  const amount = { amount: "25.00", currency };
  await withFixtureClient(client => client.query(
    `INSERT INTO goals (id, name, household_id, created_by, type, goal_type, target_amount, current_amount, currency)
     VALUES ($1, $2, $7, $8, 'save_up', 'vacation', 500, $3, $9),
            ($4, $5, $7, $8, 'save_up', 'vacation', 500, $6, $9)`,
    [from.id, from.name, from.before, to.id, to.name, to.before, owner.householdId, owner.userId, currency],
  ));

  await signInGoalViewer(page, owner.email, owner.password);
  await page.goto("/goals");
  for (const goal of [from, to]) {
    await expect(goalRow(page, goal.name).getByText(exactKwacha(goal.before))).toBeVisible();
  }

  await page.getByRole("button", { name: "Create goal transfer", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Transfer / Contribute", exact: true });
  await expect(dialog.getByRole("tab", { name: "Between Goals", exact: true })).toHaveAttribute("aria-selected", "true");
  await selectRadixOption(page, dialog.getByRole("combobox").filter({ hasText: "Select source goal" }), from.name);
  await selectRadixOption(page, dialog.getByRole("combobox").filter({ hasText: "Select destination goal" }), to.name);
  await dialog.getByLabel("Amount", { exact: true }).fill(amount.amount);

  const pair = { fromGoalId: from.id, toGoalId: to.id };
  const step: SubmitStep = { name: "goal-transfer", method: "POST", path: "/api/goals/transfers", bindField: "fromGoalId" };
  const posted = await submitStep(page, step,
    () => dialog.getByRole("button", { name: "Transfer", exact: true }).click(), { bound: from.id });
  expect(posted.request().postDataJSON()).toMatchObject({ ...pair, amount });
  const { transfer } = await signedGoalData<{ transfer: { id: string } }>(posted, owner.userId, owner.householdId, 201);
  expect(transfer).toMatchObject({ ...pair, amount });
  await expect(dialog).toBeHidden();

  const [refresh] = await Promise.all([
    page.waitForRequest(request => {
      const { pathname, search } = new URL(request.url());
      return request.method() === "GET" && pathname + search === "/api/goals?includeCompleted=true";
    }),
    page.reload(),
  ]);
  const list = await refresh.response();
  if (!list) throw new Error("The goal list reload did not return a response");
  const goals = await signedGoalData<Array<{ id: string }>>(list, owner.userId, owner.householdId);
  for (const goal of [from, to]) {
    expect(goals.find(row => row.id === goal.id)).toMatchObject({
      currentAmount: { amount: goal.after, currency },
    });
    await expect(goalRow(page, goal.name).getByText(exactKwacha(goal.after))).toBeVisible();
  }

  const [history] = await Promise.all([
    goalRead(page, `/api/goals/${from.id}/transfers`),
    goalRow(page, from.name).click(),
  ]);
  expect(await signedGoalData(history, owner.userId, owner.householdId))
    .toMatchObject([{ id: transfer.id, ...pair, amount }]);

  const { rows } = await withFixtureClient(client => client.query(
    `SELECT id, from_goal_id AS "fromGoalId", to_goal_id AS "toGoalId", amount::text, created_by AS "createdBy"
     FROM goal_transfers WHERE household_id = $1 AND from_goal_id = $2 AND to_goal_id = $3`,
    [owner.householdId, from.id, to.id],
  ));
  expect(rows).toEqual([{ id: transfer.id, ...pair, amount: amount.amount, createdBy: owner.userId }]);
});

async function expectGoalProgress(surface: Locator, progress: { amount: string; percent: number } | null) {
  const unavailable = surface.getByText("Progress unavailable", { exact: true });
  if (progress === null) {
    await expect(unavailable).toBeVisible();
    // The target is the only number in this undated goal's progress display.
    await expect(surface).toHaveText(/^[^\d%]*864\.50[^\d%]*$/);
    await expect(surface.getByText(goalStatus)).toHaveCount(0);
  } else {
    await expect(surface.getByText(`$${progress.amount}`, { exact: true })).toBeVisible();
    // The list hides its percentage on narrow screens.
    await expect(surface.getByText(`${progress.percent}%`, { exact: true })).toHaveCount(1);
    await expect(surface.getByText(goalStatus)).toBeVisible();
    await expect(unavailable).toHaveCount(0);
  }
}

test("shared save-up goal keeps its native target when private funding hides progress", async ({ page, browser }) => {
  const peerId = randomUUID();
  const peerEmail = `goal-peer-${peerId}@example.test`;
  const accountId = randomUUID();
  const funded = { id: randomUUID(), name: "Synthetic shared savings" };
  const unfunded = { id: randomUUID(), name: "Synthetic unfunded savings" };
  const privateForecast = { id: randomUUID(), name: "Synthetic savings with a withheld projection" };
  const privateMonthlyAmount = "691.60";
  const visibleForecasts = [
    { id: randomUUID(), name: "Synthetic ZMW projection", amount: "10.25", currency: "ZMW", shown: "K10.25", completed: false },
    { id: randomUUID(), name: "Synthetic USD projection", amount: "20.50", currency: "USD", shown: "$20.50", completed: false },
    { id: randomUUID(), name: "Synthetic completed EUR goal", amount: "0.00", currency: "EUR", shown: "\u20ac0.00", completed: true },
  ];
  const owner = await createCompletionFixture();
  let peerContext: BrowserContext | undefined;

  try {
    await withFixtureClient(async client => {
      await client.query("BEGIN");
      try {
        await client.query(`INSERT INTO users (id, username, email, password_hash, timezone, email_verified)
          SELECT $1, $2, $3, password_hash, timezone, true FROM users WHERE id = $4`,
        [peerId, `goal-peer-${peerId}`, peerEmail, owner.userId]);
        await client.query("INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')",
          [owner.householdId, peerId]);
        await client.query("INSERT INTO user_display_settings (user_id, currency, number_format) VALUES ($1, 'GBP', 'US')", [peerId]);
        await client.query(`INSERT INTO accounts (id, household_id, owner_user_id, name, type, currency, is_private)
          VALUES ($1, $2, $3, 'Synthetic private cash', 'checking', $4, true)`,
        [accountId, owner.householdId, owner.userId, nativeTarget.currency]);
        await client.query(`INSERT INTO goals (id, name, household_id, created_by, type, goal_type, target_amount, currency)
          VALUES ($1, $2, $5, $6, 'save_up', 'vacation', $7, $8), ($3, $4, $5, $6, 'save_up', 'vacation', $7, $8)`,
        [funded.id, funded.name, unfunded.id, unfunded.name, owner.householdId, owner.userId, nativeTarget.amount, nativeTarget.currency]);
        // The signed link recalculates the dated private goal after funding. This
        // deadline keeps the monthly divisor at one across a household-day rollover.
        await client.query(`INSERT INTO goals (id, name, household_id, created_by, type, goal_type, target_amount, currency, target_date)
          VALUES ($1, $2, $3, $4, 'save_up', 'vacation', $5, $6, CURRENT_DATE + 14)`,
        [privateForecast.id, privateForecast.name, owner.householdId, owner.userId, nativeTarget.amount, nativeTarget.currency]);
        for (const forecast of visibleForecasts) {
          const target = forecast.completed ? "45.00" : forecast.amount;
          await client.query(`INSERT INTO goals
            (id, name, household_id, created_by, type, goal_type, target_amount, current_amount, currency, target_date,
             monthly_projection, status, is_completed, completed_at)
            VALUES ($1, $2, $3, $4, 'save_up', 'vacation', $5, $6, $7, CURRENT_DATE + 14,
                    $8, $9, $10, CASE WHEN $10 THEN now() END)`,
          [forecast.id, forecast.name, owner.householdId, owner.userId, target, forecast.completed ? target : "0.00",
            forecast.currency, forecast.amount, forecast.completed ? "completed" : "on_track", forecast.completed]);
        }
        await client.query("COMMIT");
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    });

    await signInGoalViewer(page, owner.email, owner.password);
    await fundGoalFromPrivateAccount(page, owner, funded.id, accountId);
    await fundGoalFromPrivateAccount(page, owner, privateForecast.id, accountId, "Synthetic private forecast funding");
    peerContext = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    const peerPage = await peerContext.newPage();
    await signInGoalViewer(peerPage, peerEmail, owner.password);

    const display = await peerPage.request.get("/api/settings/display");
    expect(display.status()).toBe(200);
    expect(await display.json()).toMatchObject({
      success: true,
      data: { settings: { userId: peerId, currency: "GBP", numberFormat: "US" } },
    });

    for (const viewer of [
      { page, id: owner.userId, goals: [{ ...funded, progress: { amount: privateContribution.amount, percent: 20 } }] },
      { page: peerPage, id: peerId, goals: [{ ...funded, progress: null }, { ...unfunded, progress: { amount: "0.00", percent: 0 } }] },
    ]) {
      const [listResponse] = await Promise.all([
        goalRead(viewer.page, "/api/goals?includeCompleted=true"),
        viewer.page.goto("/goals"),
      ]);
      const listed = await signedGoalData<Array<{ id: string; percentComplete?: number | null }>>(
        listResponse, viewer.id, owner.householdId,
      );
      await test.step("Monthly projections use this viewer's signed goal list", async () => {
        const isPeer = viewer.id === peerId;
        expect(listed.find(goal => goal.id === privateForecast.id)).toMatchObject({
          name: privateForecast.name,
          targetAmount: nativeTarget,
          progressAvailability: isPeer ? "unavailable" : "available",
          currentAmount: isPeer ? null : privateContribution,
          monthlyProjection: isPeer ? null : { amount: privateMonthlyAmount, currency: nativeTarget.currency },
          ...(isPeer ? { projectedCompletionDate: null } : {}),
        });

        if (isPeer) {
          const panel = viewer.page.getByRole("tabpanel", { name: "Save Up", exact: true });
          const card = panel.getByText("Monthly Projection", { exact: true }).locator("..");
          await expect(card).toBeVisible();
          for (const { id, name, amount, currency, shown, completed } of visibleForecasts) {
            expect(listed.find(goal => goal.id === id)).toMatchObject({
              name, progressAvailability: "available", isCompleted: completed,
              monthlyProjection: { amount, currency },
            });
            await expect(card.getByText(shown, { exact: true })).toBeVisible();
          }
          const hiddenRow = goalRow(viewer.page, privateForecast.name);
          await expect(hiddenRow.getByText("Progress unavailable", { exact: true })).toBeVisible();
          await expect(hiddenRow.getByText("Target: $864.50", { exact: true })).toBeVisible();
          await expect(card.getByText(/^[^\d]*\d[\d,.]*$/)).toHaveCount(visibleForecasts.length);
          await expect(card.getByText("Combined total unavailable", { exact: true })).toBeVisible();
          await expect(card).not.toContainText(privateMonthlyAmount);
        }
      });

      for (const { id, name, progress } of viewer.goals) {
        const expected = {
          id, name, type: "save_up", currency: nativeTarget.currency, targetAmount: nativeTarget,
          progressAvailability: progress === null ? "unavailable" : "available",
          currentAmount: progress === null ? null : { amount: progress.amount, currency: nativeTarget.currency },
          status: progress === null ? null : expect.stringMatching(/^(on_track|behind|at_risk)$/),
        };
        const entry = listed.find(goal => goal.id === id);
        expect(entry).toMatchObject(expected);
        if (progress === null) expect(entry?.percentComplete ?? null).toBeNull();
        const row = goalRow(viewer.page, name);
        await expect(row.getByText(`${progress === null ? "Target:" : "of"} $${nativeTarget.amount}`, { exact: true })).toBeVisible();
        await expectGoalProgress(row, progress);

        const [detailResponse] = await Promise.all([goalRead(viewer.page, `/api/goals/${id}`), row.click()]);
        expect(await signedGoalData(detailResponse, viewer.id, owner.householdId)).toMatchObject({
          ...expected, percentComplete: progress?.percent ?? null,
        });
        const dialog = viewer.page.getByRole("dialog", { name: "Goal details", exact: true });
        await expect(dialog.getByRole("heading", { name, exact: true })).toBeVisible();
        await expect(dialog.getByText(`${progress === null ? "Target: " : ""}$${nativeTarget.amount}`, { exact: true })).toBeVisible();
        await expectGoalProgress(dialog, progress);
        if (progress) await expect(dialog.getByText(`${progress.percent}%`, { exact: true })).toBeVisible();
        await dialog.getByRole("button", { name: "Close", exact: true }).click();
        await expect(dialog).toBeHidden();
      }
    }
  } finally {
    try {
      try {
        await drainGoalViewer(page.context());
      } finally {
        if (peerContext) {
          try {
            await drainGoalViewer(peerContext);
          } finally {
            await peerContext.close();
          }
        }
      }
    } finally {
      // The new household owns the goals, private account, transaction and links.
      await withFixtureClient(async client => {
        const actorIds = [owner.userId, peerId];
        await client.query("BEGIN");
        try {
          // Session saves lock the user before writing the session row.
          await client.query("SELECT id FROM users WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE", [actorIds]);
          await client.query(`DELETE FROM security_audit_logs
            WHERE user_id = ANY($1::uuid[]) OR target_user_id = ANY($1::uuid[])`, [actorIds]);
          await client.query(`DELETE FROM "session"
            WHERE sess->>'userId' = ANY($1::text[]) OR sess->>'mfaPendingUserId' = ANY($1::text[])`, [actorIds]);
          await client.query("DELETE FROM households WHERE id = $1", [owner.householdId]);
          await client.query("DELETE FROM users WHERE id = ANY($1::uuid[])", [actorIds]);
          await client.query("COMMIT");
        } catch (error) {
          await client.query("ROLLBACK");
          throw error;
        }
      });
    }
  }
});
