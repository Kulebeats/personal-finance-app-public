/** Content-Security-Policy violations a page reports, for the production-mode specs. */
import type { BrowserContext, Page } from "@playwright/test";
import { expect } from "../protected-test";

declare global {
  interface Window { cspViolations?: string[] }
}

/** Records every CSP violation a page reports, from before its first script runs. */
export async function recordCspViolations(context: BrowserContext): Promise<void> {
  await context.addInitScript(() => {
    const recorded: string[] = [];
    window.cspViolations = recorded;
    document.addEventListener("securitypolicyviolation", (event) => {
      recorded.push(`${event.violatedDirective} ${event.blockedURI}`);
    });
  });
}

export async function expectNoCspViolations(page: Page, path: string): Promise<void> {
  await page.waitForLoadState("networkidle");
  const recorded = await page.evaluate(() => window.cspViolations);
  expect(Array.isArray(recorded), `CSP recorder initialized on ${path}`).toBe(true);
  expect(recorded, `CSP violations on ${path}`).toEqual([]);
}
