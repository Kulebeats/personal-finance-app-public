const UNSAFE_LAUNCH = "PFA_MFA_UNSAFE_BROWSER_OPTIONS";
const UNSAFE_OPTIONS = /^--(?:debug|headed|trace|ui(?:-host|-port)?)(?:=|$)/;
const EXTRA_REPORTER_ERROR = "Production MFA cannot run with an additional Playwright reporter";
const DEBUG_ENV = [
  "DEBUG", "NODE_DEBUG", "PWDEBUG", "PWPAUSE", "PWTEST_WATCH", "PW_RUNNER_DEBUG",
  "PW_TEST_DEBUG_REPORTERS", "PW_TEST_CONNECT_WS_ENDPOINT", "PW_TEST_REUSE_CONTEXT",
];

/** Pin regular production runs to line and preserve the mutation runner's JSON. */
export function productionBrowserReporter(args = process.argv.slice(2), env = process.env): string {
  // Retain this in the forked worker even when it reloads the config without CLI args.
  if (args.some(arg => arg === "test-server" || UNSAFE_OPTIONS.test(arg))) env[UNSAFE_LAUNCH] = "1";
  if (env.PFA_E2E_MUTATION === "each-step") return env.PW_REPORTER ?? "line";
  // Playwright 1.58 appends this reporter outside the resolved reporter list.
  if (env.PW_TEST_REPORTER) throw new Error(EXTRA_REPORTER_ERROR);
  return "line";
}

/** Set before the MFA worker creates a browser context or enters a credential. */
export function protectProductionMfaArtifacts(reporters: readonly (readonly [string, unknown?])[], env = process.env): void {
  if (env.PW_TEST_REPORTER) throw new Error(EXTRA_REPORTER_ERROR);
  if (reporters.length !== 1 || reporters[0][0] !== "line" || env[UNSAFE_LAUNCH] ||
      env.PFA_E2E_MUTATION || DEBUG_ENV.some(name => env[name])) {
    throw new Error("Production MFA browser tests require a non-interactive line-only run with debugging and tracing disabled");
  }
  // Playwright 1.58 captures error-context.md separately from screenshots and trace.
  env.PLAYWRIGHT_NO_COPY_PROMPT = "1";
}
