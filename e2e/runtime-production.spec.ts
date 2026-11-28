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
import type { BrowserContext, Page } from "@playwright/test";
import { createCompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { test, expect } from "./protected-test";
import { signInAs } from "./utils/fixture-session";
import { IS_PRODUCTION_RUNTIME, contextFrom, expectProductionProfile } from "./utils/production-profile";

const HSTS_MAX_AGE = "max-age=31536000";
const PAGES = ["/", "/transactions", "/accounts", "/budget", "/goals", "/reports", "/settings/security"];

declare global {
  interface Window { cspViolations?: string[] }
}

/** Records every CSP violation a page reports, from before its first script runs. */
async function recordCspViolations(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    window.cspViolations = [];
    document.addEventListener("securitypolicyviolation", (event) => {
      window.cspViolations?.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
}

const violations = (page: Page) => page.evaluate(() => window.cspViolations ?? []);

test.beforeEach(async ({ request }) => {
  expect(IS_PRODUCTION_RUNTIME, "run this spec with playwright.production-runtime.config.ts").toBe(true);
  await expectProductionProfile(request);
});

test("the app is served over TLS with HSTS and CSP, and the built client loads without a CSP violation", async ({ browser }) => {
  const fixture = await createCompletionFixture();
  const context = await contextFrom(browser, 140);
  await recordCspViolations(context);
  const page = await context.newPage();

  const login = await page.goto("/login");
  expect(new URL(page.url()).protocol).toBe("https:");
  const headers = login!.headers();
  expect(headers["strict-transport-security"]).toContain(HSTS_MAX_AGE);
  expect(headers["content-security-policy"]).toContain("default-src 'self'");
  expect(headers["content-security-policy"]).toContain("script-src 'self' 'wasm-unsafe-eval'");

  await signInAs(page, fixture);
  for (const path of PAGES) {
    await page.goto(path);
    await page.waitForLoadState("networkidle");
    expect(await violations(page), `CSP violations on ${path}`).toEqual([]);
  }
  await context.close();
});

test("the session and CSRF cookies are Secure, and the CSRF cookie is __Host- prefixed", async ({ browser }) => {
  const fixture = await createCompletionFixture();
  const context = await contextFrom(browser, 141);
  const page = await context.newPage();
  await signInAs(page, fixture);

  const cookies = await context.cookies();
  const byName = (name: string) => cookies.find((cookie) => cookie.name === name);
  expect(byName("connect.sid")).toMatchObject({ secure: true, httpOnly: true, sameSite: "Lax" });
  const csrf = byName("__Host-csrf");
  expect(csrf).toMatchObject({ secure: true, httpOnly: true, path: "/" });
  // __Host-: host-only, so no leading-dot domain.
  expect(csrf?.domain).toBe(new URL(page.url()).hostname);
  expect(byName("csrf-token"), "the development CSRF cookie name is not used in production").toBeUndefined();
  await context.close();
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
