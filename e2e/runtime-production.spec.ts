/**
 * The production runtime only (playwright.production-runtime.config.ts): what
 * NODE_ENV=production adds over the production-mode profile, read from the
 * running app. The production-*.spec.ts specs run alongside it unchanged.
 *
 * - The browser reaches the app over TLS, through one trusted proxy hop.
 * - HSTS and the Content-Security-Policy are sent, and the built client loads
 *   its pages without a single CSP violation.
 * - The session cookie is Secure and HttpOnly; the CSRF cookie is the
 *   __Host- prefixed one, Secure, host-only, on path /.
 * - The app's database connections are TLS, and readiness reports both the
 *   database and the Redis store healthy.
 */
import type { BrowserContext, Locator, Page } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { test, expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { IS_PRODUCTION_RUNTIME, contextFrom, expectProductionProfile } from "./utils/production-profile";

const HSTS_MAX_AGE = "max-age=31536000";
const heading = (page: Page, name: string, level = 1) => page.getByRole("heading", { name, level, exact: true });
const PAGES: { path: string; ready: (page: Page) => Locator }[] = [
  { path: "/", ready: (page) => heading(page, "Dashboard") },
  { path: "/transactions", ready: (page) => heading(page, "Transactions") },
  { path: "/accounts", ready: (page) => page.getByRole("button", { name: "Add a new account", exact: true }) },
  { path: "/budget", ready: (page) => page.getByRole("button", { name: "Budget", exact: true }) },
  { path: "/goals", ready: (page) => heading(page, "Goals") },
  { path: "/reports", ready: (page) => page.getByRole("dialog", { name: "Welcome to Your Reports Dashboard", exact: true }) },
  { path: "/settings/security", ready: (page) => heading(page, "Security", 2) },
];

declare global {
  interface Window { cspViolations?: string[] }
}

/** Records every CSP violation a page reports, from before its first script runs. */
async function recordCspViolations(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const recorded: string[] = [];
    window.cspViolations = recorded;
    document.addEventListener("securitypolicyviolation", (event) => {
      recorded.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
}

async function navigate(page: Page, path: string) {
  const response = await page.goto(path);
  if (!response?.ok()) throw new Error(`Navigation to ${path} failed (HTTP ${response?.status() ?? "no response"})`);
  await expect(page).toHaveURL(path);
  return response;
}

/**
 * Close the guarded pages first, then wait for their in-flight route handlers before
 * disposing the context that owns the fetched responses (as completion-r01.spec.ts does).
 * networkidle alone can return from an earlier document state after an SPA navigation.
 */
async function closeDrained(context: BrowserContext): Promise<void> {
  for (const page of context.pages()) await page.close();
  await context.unrouteAll({ behavior: "wait" });
  await context.close();
}

async function expectNoCspViolations(page: Page, path: string): Promise<void> {
  await page.waitForLoadState("networkidle");
  const recorded = await page.evaluate(() => window.cspViolations);
  expect(Array.isArray(recorded), `CSP recorder initialized on ${path}`).toBe(true);
  expect(recorded, `CSP violations on ${path}`).toEqual([]);
}

test.beforeEach(async ({ request }) => {
  expect(IS_PRODUCTION_RUNTIME, "run this spec with playwright.production-runtime.config.ts").toBe(true);
  await expectProductionProfile(request);
});

test("the app is served over TLS with HSTS and CSP, and the built client loads without a CSP violation", async ({ browser }) => {
  const fixture = await createCompletionFixture();
  const context = await contextFrom(browser, 140);
  try {
    await recordCspViolations(context);
    const page = await context.newPage();
    const login = await navigate(page, "/login");
    expect(new URL(page.url()).protocol).toBe("https:");
    const headers = login.headers();
    expect(headers["strict-transport-security"]).toContain(HSTS_MAX_AGE);
    expect(headers["content-security-policy"]).toContain("default-src 'self'");
    expect(headers["content-security-policy"]).toContain("script-src 'self' 'wasm-unsafe-eval'");

    const signIn = page.getByRole("button", { name: /sign in/i });
    await expect(signIn).toBeVisible();
    await expectNoCspViolations(page, "/login");
    await page.getByLabel(/email/i).fill(fixture.email);
    await page.getByPlaceholder(/enter your password/i).fill(fixture.password);
    const [loginResponse] = await Promise.all([
      page.waitForResponse((response) => new URL(response.url()).pathname === "/api/auth/login" && response.request().method() === "POST"),
      signIn.click(),
    ]);
    expect(loginResponse.ok(), "sign-in request succeeded").toBe(true);
    await expect(page).toHaveURL("/");
    await expectNoCspViolations(page, "sign-in transition");

    for (const { path, ready } of PAGES) {
      await navigate(page, path);
      await expect(ready(page), `content for ${path}`).toBeVisible({ timeout: 30_000 });
      await expectNoCspViolations(page, path);
    }
  } finally {
    await closeDrained(context);
  }
});

test("the session and CSRF cookies are Secure, and the CSRF cookie is __Host- prefixed", async ({ browser }) => {
  const fixture = await createCompletionFixture();
  const context = await contextFrom(browser, 141);
  try {
    const page = await context.newPage();
    await signInAs(page, fixture);
    // Signed in for real: the dashboard renders before the cookies are read.
    await expect(heading(page, "Dashboard")).toBeVisible({ timeout: 30_000 });

    const cookies = await context.cookies();
    const byName = (name: string) => cookies.find((cookie) => cookie.name === name);
    expect(byName("connect.sid")).toMatchObject({ secure: true, httpOnly: true, sameSite: "Lax" });
    const csrf = byName("__Host-csrf");
    expect(csrf).toMatchObject({ secure: true, httpOnly: true, path: "/" });
    // __Host-: host-only, so no leading-dot domain.
    expect(csrf?.domain).toBe(new URL(page.url()).hostname);
    expect(byName("csrf-token"), "the development CSRF cookie name is not used in production").toBeUndefined();
  } finally {
    // The first runtime run closed this context with dashboard fetches in flight, and
    // route.fulfill met a disposed response; drain the handlers first.
    await closeDrained(context);
  }
});

test("the app talks to its database over TLS, and readiness reports the database and Redis healthy", async ({ request }) => {
  const ready = await request.get("/health/ready", { headers: { Authorization: `Bearer ${process.env.CRON_SECRET}` } });
  expect(ready.status()).toBe(200);
  const body = await ready.json() as { checks?: Record<string, { status: string }> };
  expect(body.checks).toMatchObject({ database: { status: "healthy" }, cache: { status: "healthy" } });

  const { rows: [connections] } = await withFixtureClient((client) => client.query<{ tls: number }>(
    `SELECT count(*) FILTER (WHERE s.ssl)::int AS tls FROM pg_stat_activity a JOIN pg_stat_ssl s USING (pid)
     WHERE a.datname = current_database() AND a.pid <> pg_backend_pid()`));
  expect(connections.tls, "no app connection to the database uses TLS").toBeGreaterThan(0);
});
