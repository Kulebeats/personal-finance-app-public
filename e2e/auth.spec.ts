import { test, expect } from "./protected-test";
import { getTestUser } from "./utils/testUser";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { readBack, submitStep, type SubmitStep } from "./utils/submit";
import { testWithMutants } from "./utils/mutants";

const loadTestUser = () => getTestUser();

/**
 * Authentication E2E Tests
 *
 * Critical user flows for login, session management, and logout.
 */
test.describe("Authentication", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/login");
  });

  test("should display login form", async ({ page }) => {
    await expect(page.getByText(/welcome back/i)).toBeVisible();
    await expect(page.getByLabel(/email/i)).toBeVisible();
    await expect(page.getByPlaceholder(/enter your password/i)).toBeVisible();
    await expect(page.getByRole("button", { name: /sign in/i })).toBeVisible();
  });

  test("should show validation errors for empty form", async ({ page }) => {
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page.locator("input:invalid")).toHaveCount(2);
  });

  test("should show error for invalid credentials", async ({ page }) => {
    await page.getByLabel(/email/i).fill("invalid@example.com");
    await page.getByPlaceholder(/enter your password/i).fill("wrongpassword");
    await page.getByRole("button", { name: /sign in/i }).click();

    await expect(page.getByText(/invalid email or password/i)).toBeVisible();
  });

  test("should redirect to dashboard after successful login", async ({
    page,
  }) => {
    // Use test credentials
    const testUser = loadTestUser();
    await page.getByLabel(/email/i).fill(testUser.email);
    await page.getByPlaceholder(/enter your password/i).fill(testUser.password);
    await page.getByRole("button", { name: /sign in/i }).click();

    // Should redirect to dashboard
    await expect(page).toHaveURL("/");
    await expect(
      page.getByRole("heading", { name: /dashboard/i })
    ).toBeVisible();
  });

  test("should remember email when Remember Me is checked", async ({
    page,
  }) => {
    const testUser = loadTestUser();
    await page.getByLabel(/email/i).fill(testUser.email);
    await page.getByPlaceholder(/enter your password/i).fill(testUser.password);
    await page.getByLabel(/remember me/i).check();
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL("/");
    await page.goto("/login");

    // Email should be pre-filled
    await expect(page.getByLabel(/email/i)).toHaveValue(testUser.email);
  });
});

test.describe("Session Management", () => {
  test("should redirect to login when not authenticated", async ({ page }) => {
    await page.goto("/");
    await expect(page).toHaveURL("/login");
  });

  test("should maintain session across page navigation", async ({ page }) => {
    // A synthetic household with categories, so each page renders its own
    // header rather than an empty state (QA-01: one definite anchor per page).
    const fixture = await createCompletionFixture();
    await page.goto("/login");
    await page.getByLabel(/email/i).fill(fixture.email);
    await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
    await page.getByRole("button", { name: /sign in/i }).click();
    await expect(page).toHaveURL("/");

    // Navigate to different pages
    await page.goto("/transactions");
    await expect(page).toHaveURL(/\/transactions/);
    await expect(page.getByRole("heading", { name: "Transactions", level: 1 })).toBeVisible({ timeout: 30_000 });

    await page.goto("/budget");
    await expect(page).toHaveURL(/\/budget/);
    // The Budget/Forecast toggle is in BudgetPageHeader, which Budget.tsx renders
    // only when the household has categories (the empty state replaces the page).
    await expect(page.getByRole("button", { name: "Budget", exact: true })).toBeVisible({ timeout: 30_000 });
  });
});

/**
 * Remember Me (QA-01, scripts/e2e-mutation-check.mjs): a successful login with
 * it checked stores a 30-day session instead of a 1-day one
 * (auth.session.service.ts). Its corrupt mutant sends rememberMe false; the
 * read-back reads the stored session's expiry and names the flag it implies.
 */
const REMEMBER_ME: SubmitStep = { name: "remember-me", method: "POST", path: "/api/auth/login", corruptField: "rememberMe" };
const DAY_MS = 24 * 60 * 60 * 1000;
const REMEMBERED_MS = 30 * DAY_MS;
/** Time the login itself may take between the anchor and the server's expiry stamp. */
const LIFETIME_SLACK_MS = 5 * 60 * 1000;

/**
 * The stored session's lifetime, measured from `since`, as the rememberMe flag
 * it implies: "true" for 30 days, "false" for 1 day, the hours otherwise.
 * expires_at holds UTC wall time (a JS Date written to a timestamp column).
 */
async function storedRememberMe(userId: string, since: number): Promise<string> {
  const rows = await withFixtureClient(async client => (await client.query<{ expires_ms: string }>(
    "select (extract(epoch from expires_at at time zone 'UTC') * 1000)::bigint::text as expires_ms from user_sessions where user_id=$1",
    [userId])).rows);
  if (rows.length !== 1) throw new Error(`expected one stored session, found ${rows.length}`);
  const lifetime = Number(rows[0].expires_ms) - since;
  const near = (target: number) => lifetime >= target && lifetime <= target + LIFETIME_SLACK_MS;
  if (near(REMEMBERED_MS)) return "true";
  if (near(DAY_MS)) return "false";
  return `${Math.floor(lifetime / (60 * 60 * 1000))}h`;
}

testWithMutants("Remember Me signs in with the 30-day session lifetime", { corrupt: [REMEMBER_ME] }, async (page) => {
  const fixture = await createCompletionFixture();
  await page.goto("/login");
  await page.getByLabel(/email/i).fill(fixture.email);
  await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
  await page.getByLabel(/remember me/i).check();
  const since = Date.now();
  const response = await submitStep(page, REMEMBER_ME, () => page.getByRole("button", { name: /sign in/i }).click());
  expect(response.status()).toBe(200);
  await readBack(REMEMBER_ME, "true", { db: () => storedRememberMe(fixture.userId, since) });
  await expect(page).toHaveURL("/");
});
