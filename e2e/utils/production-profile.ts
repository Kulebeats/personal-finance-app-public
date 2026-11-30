/**
 * Shared steps for the production-mode profile specs (playwright.production.config.ts,
 * server/testing/production-profile.ts).
 */
import type { APIRequestContext, Browser, BrowserContext } from "@playwright/test";
import { expect } from "../protected-test";

/**
 * The production runtime (playwright.production-runtime.config.ts) runs the
 * same specs with NODE_ENV=production; the ordinary profile runs development.
 */
export const IS_PRODUCTION_RUNTIME = process.env.PFA_BROWSER_RUNTIME === "production";

/**
 * Fails unless the running app has left test mode, and is in the runtime this
 * run asked for, so a spec in this profile can never pass against a server
 * whose CSRF and limiters skip themselves, nor a production run against a
 * development server.
 */
export async function expectProductionProfile(request: APIRequestContext): Promise<void> {
  const response = await request.get("/__test/profile");
  expect(response.status(), "the server is not running the production-mode profile").toBe(200);
  expect(await response.json()).toEqual({
    profile: "production", nodeEnv: IS_PRODUCTION_RUNTIME ? "production" : "development", client: "built", trustProxy: "1",
  });
}

/** The extra headers each context was given, since Playwright can set them but not read them back. */
const contextHeaders = new WeakMap<BrowserContext, Record<string, string>>();

/**
 * A browser context with its own client address. The profile trusts one proxy
 * hop (TRUST_PROXY=1, as in production), so the per-IP credential limiter keys
 * each context by this header and one spec cannot spend another's budget.
 * Addresses are from TEST-NET-3 (RFC 5737), reserved for documentation.
 */
export async function contextFrom(browser: Browser, lastOctet: number): Promise<BrowserContext> {
  const headers = { "X-Forwarded-For": `203.0.113.${lastOctet}` };
  const context = await browser.newContext({ extraHTTPHeaders: headers });
  contextHeaders.set(context, headers);
  return context;
}

/**
 * Moves a context (its cookies kept) to another client address. setExtraHTTPHeaders
 * replaces the whole set, so the other headers set through contextFrom and this
 * helper are kept; a header set on the context any other way is not tracked.
 */
export async function moveContextTo(context: BrowserContext, lastOctet: number): Promise<void> {
  const headers = { ...contextHeaders.get(context), "X-Forwarded-For": `203.0.113.${lastOctet}` };
  await context.setExtraHTTPHeaders(headers);
  contextHeaders.set(context, headers);
}
