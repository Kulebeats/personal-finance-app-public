import { test, expect } from "./protected-test";
import { getTestUser } from "./utils/testUser";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";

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
