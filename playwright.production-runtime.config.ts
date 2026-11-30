import { defineConfig } from "@playwright/test";
import production from "./playwright.production.config";

/**
 * The production runtime: playwright.production.config.ts's specs and guards
 * with the app under NODE_ENV=production (server/testing/production-profile.ts),
 * plus runtime-production.spec.ts for what only production adds. Run by the
 * opt-in workflow .github/workflows/production-runtime.yml, never on a PR.
 *
 * The manifest origin is https, served by the in-process TLS front with the
 * job's generated certificate. Browsers ignore that certificate's issuer
 * (ignoreHTTPSErrors); Node, which fetches the identity endpoint before any
 * fixture write, trusts it through NODE_EXTRA_CA_CERTS.
 */
if (process.env.PFA_BROWSER_RUNTIME !== "production") {
  throw new Error("playwright.production-runtime.config.ts needs PFA_BROWSER_RUNTIME=production");
}
if (!process.env.NODE_EXTRA_CA_CERTS) {
  throw new Error("playwright.production-runtime.config.ts needs NODE_EXTRA_CA_CERTS set to the job's CA");
}
const webServer = Array.isArray(production.webServer) ? production.webServer[0] : production.webServer;
if (!webServer) throw new Error("playwright.production.config.ts declares no web server");

export default defineConfig({
  ...production,
  testMatch: ["production-*.spec.ts", "runtime-production.spec.ts"],
  use: { ...production.use, ignoreHTTPSErrors: true },
  webServer: { ...webServer, ignoreHTTPSErrors: true, env: { ...webServer.env, PFA_BROWSER_RUNTIME: "production" } },
});
