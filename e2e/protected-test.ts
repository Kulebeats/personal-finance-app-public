import { test as base, expect, type BrowserContext, type Route } from "@playwright/test";
import { loadTestTarget } from "../server/testing/test-target.mjs";
import { prepareBrowserClient } from "../server/testing/browser-client.mjs";
import { recordAcceptedWrite, recordTestRan, writeOwner } from "./utils/write-ledger";

const origin = loadTestTarget().server?.origin;
if (!origin) throw new Error("Protected browser tests require a manifest server origin");
await prepareBrowserClient(origin);

/** How long a failed fulfil waits for its teardown to become observable. */
const TEARDOWN_EVIDENCE_WAIT_MS = 2_000;
const TEARDOWN_POLL_MS = 50;

/**
 * The browser's own cancellation of a request, per engine: Chromium
 * net::ERR_ABORTED, Firefox NS_BINDING_ABORTED, WebKit "cancelled". Any other
 * failure (including this harness's own blockedbyclient abort) is not
 * teardown evidence.
 */
const CANCELLATION_ERROR = /^net::ERR_ABORTED$|^NS_BINDING_ABORTED$|cancel/i;

/**
 * The only fulfil errors a teardown can cause: the context's fetched response
 * was disposed with it, or the page/context/browser target is closed.
 */
const CLOSED_TARGET_ERROR = /Fetch response has been disposed|Target page, context or browser has been closed/;

/**
 * Evidence that a request has nobody left to receive it: its context closed,
 * the browser cancelled it, its frame detached (navigation away), or its page
 * closed. A request whose frame cannot be read (no frame) is not evidence of
 * anything.
 */
function isTornDown(route: Route, isContextClosed: () => boolean): boolean {
  if (isContextClosed()) return true;
  const request = route.request();
  const failure = request.failure();
  if (failure !== null && CANCELLATION_ERROR.test(failure.errorText)) return true;
  try {
    const frame = request.frame();
    return frame.isDetached() || frame.page().isClosed();
  } catch {
    return false;
  }
}

/** Teardown evidence can trail the fulfil error by a moment; wait briefly for it. */
async function awaitTeardownEvidence(route: Route, isContextClosed: () => boolean): Promise<boolean> {
  const deadline = Date.now() + TEARDOWN_EVIDENCE_WAIT_MS;
  while (!isTornDown(route, isContextClosed)) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, TEARDOWN_POLL_MS));
  }
  return true;
}

/**
 * Closed failure categories only: fetch errors can include credentials, query
 * parameters, or request headers in their raw message.
 */
function fetchFailureReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /timeout|timed out/i.test(message) ? "timeout" :
    /ECONNRESET|socket hang up/i.test(message) ? "connection-reset" :
    /ECONNREFUSED/i.test(message) ? "connection-refused" : "fetch-failed";
}

/** The built client's hashed scripts and styles (Vite's default assets folder). */
const BUILT_ASSET_PATH = /^\/assets\/[^/]+\.(?:js|css)$/;

function routeKindOf(route: Route): string {
  const pathname = new URL(route.request().url()).pathname;
  return pathname === "/@vite/client" ? "vite-client" :
    pathname.startsWith("/@fs/") ? "vite-file" :
    pathname.startsWith("/src/") ? "source-module" :
    BUILT_ASSET_PATH.test(pathname) ? "built-asset" :
    pathname.startsWith("/api/") ? "api" : "other";
}

const IDEMPOTENT_METHODS = new Set(["GET", "HEAD"]);
/** Static client code, from the dev server or the build; never "api" or "other" (documents). */
const RETRYABLE_ROUTE_KINDS = new Set(["vite-client", "vite-file", "source-module", "built-asset"]);

function isRetryableReset(route: Route, error: unknown): boolean {
  return fetchFailureReason(error) === "connection-reset" &&
    IDEMPOTENT_METHODS.has(route.request().method()) &&
    RETRYABLE_ROUTE_KINDS.has(routeKindOf(route));
}

/**
 * A retried first-attempt failure stays visible: a log line, a GitHub
 * Actions warning annotation (the workflow command must start its own line),
 * and a `fetch-retried` annotation on the running test in the report.
 */
function surfaceRetry(routeKind: string): void {
  const detail = JSON.stringify({ routeKind, reason: "connection-reset" });
  console.error("TEST BROWSER FETCH RETRIED", detail);
  if (process.env.GITHUB_ACTIONS === "true") {
    process.stdout.write(`\n::warning title=E2E client-code fetch retried::A ${routeKind} request was reset once and retried\n`);
  }
  let testInfo;
  try {
    testInfo = base.info();
  } catch {
    // No test is running (fixture setup or teardown); the log line and the
    // CI warning above still record the retry.
    return;
  }
  testInfo.annotations.push({ type: "fetch-retried", description: detail });
}

/**
 * Fetches the request from the allowed origin. Browsers bypass route
 * interception for later redirect hops, so ordinary foundation tests refuse
 * redirects (maxRedirects 0) instead of following them.
 *
 * A connection reset on a client-code GET (a dev-server module or a built
 * script or style) is retried once: the fetch can pick up a pooled keep-alive
 * socket the server has just closed after an idle gap between tests. Denying a
 * module for that leaves the app unmounted (a blank page); denying a built
 * chunk makes the app reload itself (client/src/lib/chunkReload.ts), which
 * cancels the test's own navigation with net::ERR_ABORTED. A document or an
 * API request is never retried, so its reset still fails the gate; a write is
 * never retried; a second reset is denied like any other failure.
 */
async function fetchAllowed(route: Route) {
  try {
    return await route.fetch({ maxRedirects: 0 });
  } catch (error) {
    if (!isRetryableReset(route, error)) throw error;
    surfaceRetry(routeKindOf(route));
    return route.fetch({ maxRedirects: 0 });
  }
}

async function protectContext(context: BrowserContext) {
  let isClosed = false;
  context.on("close", () => { isClosed = true; });
  const isContextClosed = () => isClosed;
  await context.route("**/*", async (route) => {
    if (new URL(route.request().url()).origin !== origin) return route.abort("blockedbyclient");
    // The owning test is read as the request is routed, before its answer can outlive the test.
    const owner = writeOwner();
    let response;
    const startedAt = Date.now();
    try {
      response = await fetchAllowed(route);
    } catch (error) {
      console.error("TEST BROWSER FETCH DENIED", JSON.stringify({
        routeKind: routeKindOf(route),
        reason: fetchFailureReason(error), elapsedMs: Date.now() - startedAt,
      }));
      return route.abort("blockedbyclient");
    }
    if ([301, 302, 303, 307, 308].includes(response.status())) {
      console.error("TEST BROWSER REDIRECT DENIED: ordinary foundation profile does not support HTTP redirects");
      return route.abort("blockedbyclient");
    }
    // The server has answered this request; a 2xx write goes in the QA-01 write ledger.
    recordAcceptedWrite(owner, route.request(), response.status());
    try {
      await route.fulfill({ response });
    } catch (error) {
      // Dropped only when the error is the closed-target/disposed-response
      // error AND there is proof nobody is left to deliver it to (the context
      // closed, the browser cancelled the request, its frame detached or its
      // page closed). The request was already fetched from the allowed origin
      // only, so dropping it denies nothing. Any other fulfil error, or one
      // without that proof, is a real harness failure and is rethrown.
      const message = error instanceof Error ? error.message : "";
      if (CLOSED_TARGET_ERROR.test(message) && await awaitTeardownEvidence(route, isContextClosed)) return;
      throw error;
    }
  });
  await context.routeWebSocket("**/*", (socket) => {
    const url = new URL(socket.url());
    url.protocol = url.protocol === "ws:" ? "http:" : "https:";
    if (url.origin === origin) socket.connectToServer();
    else socket.close();
  });
}

const protectedBrowser = base.extend({
  browser: async ({ browser }, use) => {
    const newContext = browser.newContext.bind(browser);
    const newPage = browser.newPage.bind(browser);
    browser.newContext = async (options) => {
      const context = await newContext({ ...options, serviceWorkers: "block" });
      await protectContext(context);
      return context;
    };
    browser.newPage = async (options) => {
      const page = await newPage({ ...options, serviceWorkers: "block" });
      await protectContext(page.context());
      return page;
    };
    try { await use(browser); }
    finally { browser.newContext = newContext; browser.newPage = newPage; }
  },
});

/** Every test records the spec it ran from in the QA-01 write ledger (e2e/utils/write-ledger.ts). */
export const test = protectedBrowser.extend<{ writeLedger: void }>({
  writeLedger: [async ({}, use, testInfo) => {
    recordTestRan(testInfo);
    await use();
  }, { auto: true }],
});
export { expect };
export type { Page } from "@playwright/test";
