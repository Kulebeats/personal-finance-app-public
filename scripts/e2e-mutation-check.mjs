#!/usr/bin/env node
/**
 * QA-01 / R20.2 CI mutation check.
 *
 * Runs each mutation-checked spec with PFA_E2E_MUTATION=each-step and only its
 * `mutant:` tests (e2e/utils/mutants.ts). A corrupt mutant sends one submit
 * with one field changed, so the write succeeds with a wrong value and only
 * the spec's read-back can catch it (e2e/utils/submit.ts). A green mutant
 * means the spec's assertions do not depend on that write, so this fails.
 *
 * A red mutant counts as killed only when the test annotated it
 * mutation-killed-by: the server accepted the rewritten request (its own
 * 2xx) and the failure came from the read-back the spec declares for that
 * step. A mutation-invalid annotation (field never sent, write rejected,
 * failure outside the read-back), or a red mutant with neither annotation
 * (e.g. a test timeout), fails this script. It also fails when a spec yields
 * no mutants, or
 * when Playwright itself errors outside a test (a config or server failure is
 * not a red mutant).
 *
 * Profiles: with no argument it runs the test-mode specs (smoke and
 * completion configs). `--profile production` runs the production-*.spec.ts
 * mutants against playwright.production.config.ts, whose server serves the
 * built client with CSRF and the limiters live, so CI runs it after
 * `npx vite build`.
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';

const root = fileURLToPath(new URL('../', import.meta.url));
const COMPLETION = 'playwright.completion.config.ts';
const SMOKE = 'playwright.config.ts';
const PRODUCTION = 'playwright.production.config.ts';
/**
 * Each mutation-checked spec, and the exact mutants it must yield. A mutant is
 * its journey (the testWithMutants title), its submit step's name, and the
 * request it corrupts: method, path (a string, or a RegExp tested against the
 * rewritten request's pathname) and body field. The test's mutation-target
 * annotation must equal one entry, and its kill evidence must come from a
 * request with that method, path and field (e2e/utils/mutants.ts). So a mutant
 * that disappears, is renamed, or is swapped for another write under the same
 * step name fails the check, as does an unexpected one.
 */
const m = (journey, step, method, path, field) => ({ journey, step, method, path, field });
const TRANSACTIONS = '/api/transactions';
const ACCOUNTS = '/api/accounts';
const REPORT_WIDGETS = '/api/settings/report-widgets';
const SPECS = [
  { spec: 'e2e/completion-r12-holdings-currency.spec.ts', config: COMPLETION, mutants: [
    m('switches actual holding and portfolio values between ZMW and USD without changing financial records', 'zmw-opening', 'POST', '/api/investments/holdings', 'quantity')] },
  { spec: 'e2e/completion-r13-bond-entry.spec.ts', config: COMPLETION, mutants: [
    m('an empty-equity user records an accountless reopened950/face1000 bond through Investments and reloads its real issue schedule', 'grz-bond', 'POST', '/api/grz/bonds', 'purchasePrice')] },
  { spec: 'e2e/completion-r13-grz-evidence.spec.ts', config: COMPLETION, mutants: [
    m('an acquired bond records explicit basis and two same-day market forms, survives reload, and changes wealth without posting cash', 'grz-bond', 'POST', '/api/grz/bonds', 'purchasePrice'),
    m('an acquired bond records explicit basis and two same-day market forms, survives reload, and changes wealth without posting cash', 'acquisition-evidence', 'POST', /^\/api\/grz\/bonds\/[^/]+\/principal-basis$/, 'sourceReference')] },
  { spec: 'e2e/completion-r13-holding-delete.spec.ts', config: COMPLETION, mutants: [
    m('refuses removal of a genuinely fully sold holding and retains its booked financial history', 'holding-opening', 'POST', '/api/investments/holdings', 'quantity')] },
  { spec: 'e2e/completion-r13-sip-plan.spec.ts', config: COMPLETION, mutants: [
    m('records a native USD SIP under ZMW display, confirms its signed terms and reloads it inactive', 'sip-plan', 'POST', '/api/investments/recurring', 'amount')] },
  { spec: 'e2e/journey-first-household.spec.ts', config: COMPLETION, mutants: [
    m('first household: sign-up to report through the real UI @phone', 'transaction', 'POST', TRANSACTIONS, 'amount'),
    m('first household: sign-up to report through the real UI @phone', 'budget', 'POST', '/api/budgets', 'amount')] },
  { spec: 'e2e/accounts.spec.ts', config: SMOKE, mutants: [
    m('creates a cash account and reads it back', 'account', 'POST', ACCOUNTS, 'name')] },
  { spec: 'e2e/transactions.spec.ts', config: SMOKE, mutants: [
    m('creates an expense and reads it back', 'transaction', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/budget.spec.ts', config: SMOKE, mutants: [
    m('a new limit is saved and read back', 'budget-limit', 'PUT', /^\/api\/budgets\/forecast\/[0-9a-f-]+$/, 'amount')] },
  { spec: 'e2e/organization.spec.ts', config: SMOKE, mutants: [
    m('renames a tag and reads it back', 'tag-edit', 'PUT', /^\/api\/tags\/[0-9a-f-]+$/, 'name')] },
  { spec: 'e2e/goals.spec.ts', config: SMOKE, mutants: [
    m('creates a save-up goal through the wizard and shows it in the list', 'goal', 'POST', '/api/goals', 'targetAmount')] },
  { spec: 'e2e/recurring.spec.ts', config: SMOKE, mutants: [
    m('Add Recurring submits a weekly rule that the list, the API and the database read back', 'recurring-create', 'POST', '/api/recurring/transaction', 'amount')] },
  { spec: 'e2e/auth.spec.ts', config: SMOKE, mutants: [
    m('Remember Me signs in with the 30-day session lifetime', 'remember-me', 'POST', '/api/auth/login', 'rememberMe')] },
  { spec: 'e2e/completion-ah13-shared-views.spec.ts', config: COMPLETION, mutants: [
    m('an owner saves a shared view that persists and applies to Transactions', 'shared-view', 'POST', '/api/settings/saved-views', 'name')] },
  { spec: 'e2e/completion-fin17-summary-refresh.spec.ts', config: COMPLETION, mutants: [
    m('the transaction summary refreshes after a transaction is added', 'transaction', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/completion-r02.spec.ts', config: COMPLETION, mutants: [
    m('verified household-free entry creates a household before financial mounting', 'household', 'POST', '/api/household', 'name')] },
  { spec: 'e2e/completion-r02-defaults.spec.ts', config: COMPLETION, mutants: [
    m('new household defaults support a real category-picker transaction', 'transaction', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/completion-r04-shared-owner.spec.ts', config: COMPLETION, mutants: [
    m('Shared account creation retains null ownership through SQL, filters, reload and fresh login', 'shared-account', 'POST', ACCOUNTS, 'name')] },
  { spec: 'e2e/completion-r04-transaction-rule.spec.ts', config: COMPLETION, mutants: [
    m('saved transaction creates a household rule with category and tag IDs', 'rule', 'POST', '/api/rules', 'name'),
    m('a privacy-only edit from the transaction list preserves the original expense and hides it from a household peer', 'privacy-edit', 'PUT', /^\/api\/transactions\/[0-9a-f-]+$/, 'isPrivate')] },
  { spec: 'e2e/completion-r05-notification-recap.spec.ts', config: COMPLETION, mutants: [
    m('notification threshold, independent recap day and display saves persist through fresh reads and reloads', 'recap-day', 'PATCH', '/api/weekly-recap/settings', 'dayOfWeek')] },
  { spec: 'e2e/completion-r05-personal-preferences.spec.ts', config: COMPLETION, mutants: [
    m('personal settings save all nine offered fields and survive a fresh server read', 'preferences', 'PUT', '/api/settings/user-preferences', 'ocrConfidenceThreshold')] },
  { spec: 'e2e/completion-r08-reconcile-balance.spec.ts', config: COMPLETION, mutants: [
    m('account detail previews a card statement and posts one reviewed correction', 'card', 'POST', ACCOUNTS, 'initialBalance')] },
  { spec: 'e2e/completion-r08-split-save.spec.ts', config: COMPLETION, mutants: [
    m('split save retains the recorded cash balance impact after reopen and reload', 'cash expense', 'POST', TRANSACTIONS, 'amount'),
    m('split save retains the recorded credit balance impact after reopen and reload', 'credit expense', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/completion-r10-budget-preview.spec.ts', config: COMPLETION, mutants: [
    m('confirmed suggestion creates a limit only for the selected month', 'budget-apply', 'POST', '/api/budgets/recalculate/apply', 'operationId')] },
  { spec: 'e2e/completion-r20.spec.ts', config: COMPLETION, mutants: [
    m('Golden A UI submissions persist through reload', 'expense', 'POST', TRANSACTIONS, 'amount')] },
  { spec: 'e2e/completion-r05-report-preferences.spec.ts', config: COMPLETION, mutants: [
    m('report setup, customization and reset survive fresh login and stay within the user', 'hide-category', 'PATCH', REPORT_WIDGETS, 'optionalWidgets.categoryBreakdown.enabled'),
    m('browser-injected report save HTTP 503 retains the layout draft and retries against the real server', 'onboarding-skip', 'PATCH', REPORT_WIDGETS, 'hasCompletedWidgetSetup')] },
  { spec: 'e2e/completion-imp01-import-wizard.spec.ts', config: COMPLETION, mutants: [
    m('IMP-01: templates download with their headers, and a synthetic .xlsx imports through the wizard', 'import-execute', 'POST', '/api/import/execute', 'rows.1.Amount')] },
  { spec: 'e2e/completion-ops012-thandi-local.spec.ts', config: COMPLETION, mutants: [
    m('with no provider configured Thandi labels its answer as a local summary', 'thandi-chat', 'POST', '/api/ai/chat', 'message')] },
  { spec: 'e2e/completion-ah05-invitations.spec.ts', config: COMPLETION, mutants: [
    m('an owner invites a member, sees it pending, resends it and revokes it', 'invite', 'POST', '/api/household/invite', 'email')] },
  { spec: 'e2e/completion-ah05-membership.spec.ts', config: COMPLETION, mutants: [
    m('an invitee accepts at /invite/:code, then leaves the household', 'invite', 'POST', '/api/household/invite', 'email')] },
  { spec: 'e2e/completion-r13-trade-fees.spec.ts', config: COMPLETION, mutants: [
    m('books fee-inclusive fractional trades from the holding dialog and reads back the FIFO gain', 'buy', 'POST', '/api/investments/transactions', 'transactionDate')] },
  { spec: 'e2e/completion-r13-opening-retry.spec.ts', config: COMPLETION, mutants: [
    m('recovers a committed opening through the other page control after losing its acknowledgement', 'custody-account', 'POST', ACCOUNTS, 'initialBalance')] },
  { spec: 'e2e/production-csrf.spec.ts', config: PRODUCTION, mutants: [
    m('a write from a second browser context without the session\'s CSRF token is refused', 'account', 'POST', ACCOUNTS, 'initialBalance'),
    m('e-mail verification works from a fresh browser that never held the registering session', 'register', 'POST', '/api/auth/register', 'fullName')] },
  { spec: 'e2e/production-mail-links.spec.ts', config: PRODUCTION, mutants: [
    m('the mailed verification link verifies the account from a fresh browser, once', 'register', 'POST', '/api/auth/register', 'fullName')] },
];

/** "Skip for Now" on the Reports onboarding persists hasCompletedWidgetSetup; its mutant lives here. */
const ONBOARDING_SKIP = { spec: 'e2e/completion-r05-report-preferences.spec.ts', step: 'onboarding-skip' };
/** A successful login's rememberMe flag sets the stored session lifetime; its mutant lives here. */
const REMEMBER_ME = { spec: 'e2e/auth.spec.ts', step: 'remember-me' };
/** The Reports onboarding's widget choice ("Save & Continue") persists the enabled widgets; its mutant lives here. */
const WIDGET_CHOICE = { spec: 'e2e/completion-r05-report-preferences.spec.ts', step: 'hide-category' };

/**
 * Specs with no mutant of their own, and why (QA-01 R20.2 re-list). A corrupt
 * mutant needs a write the browser sends with a body field the server stores
 * and accepts changed; these have none of their own. Every e2e spec (in any
 * subfolder) must be in SPECS or here: a spec in neither list fails the check
 * (a new write could otherwise ship with no mutant), and so does an entry
 * whose file no longer exists or whose reason is blank.
 *
 * `incidental` lists the writes the spec sends only to reach its subject (a
 * sign-in through the login form, whose rememberMe flag sets the stored
 * session's lifetime; the Reports onboarding's "Skip for Now"), each as the
 * spec and step whose mutant covers it; the check fails unless every one of
 * those mutants is in SPECS.
 */
const NOT_MUTATED = {
  'e2e/dashboard.spec.ts': { reason: 'read-only apart from its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/investments.spec.ts': { reason: 'read-only (the add-holding dialog is opened, not saved) apart from its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/reports.spec.ts': { reason: 'read-only apart from its sign-in through the login form and dismissing the Reports onboarding', incidental: [REMEMBER_ME, ONBOARDING_SKIP] },
  'e2e/completion-ah08-account-erasure.spec.ts': { reason: 'the erasure sends only the password and the typed word DELETE; any change to either is refused. Apart from that, its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/completion-ah11-mfa-grace.spec.ts': { reason: 'sign-in only, through the login form; the grace is seeded in the database', incidental: [REMEMBER_ME] },
  'e2e/completion-c2-credentials.spec.ts': { reason: 'every write is a refusal by design (wrong step-up, wrong current password, wrong login); a changed credential on its one successful login turns it into a refusal, but its rememberMe flag does not', incidental: [REMEMBER_ME] },
  'e2e/completion-new25-investment-tabs.spec.ts': { reason: 'read-only apart from its sign-in through the login form and dismissing the Reports onboarding', incidental: [REMEMBER_ME, ONBOARDING_SKIP] },
  'e2e/completion-new37-browser.spec.ts': { reason: 'read-only: data is seeded in the database; it reads the clipboard, the greeting, transfer labels and two CSV downloads, and its goal-wizard check asserts that nothing is sent. Apart from that, its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/completion-r01.spec.ts': { reason: 'its writes go through APIRequestContext, which page routes never see, and the revoke is a DELETE with no body. Apart from that, its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/completion-r04-recurring-lifecycle.spec.ts': { reason: 'pause sends no body; skip sends only occurrenceDate, which is never stored (a changed date is a no-op or a 409). Apart from that, its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/completion-r04-recurring-upcoming.spec.ts': { reason: 'read-only (the rules are seeded in the database) apart from its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/completion-r18-controls.spec.ts': { reason: 'control inventory; its checks open and close controls without saving, apart from its sign-in through the login form and dismissing the Reports onboarding', incidental: [REMEMBER_ME, ONBOARDING_SKIP] },
  'e2e/completion-r18-layout.spec.ts': { reason: 'layout only, apart from its sign-in through the login form and dismissing the Reports onboarding', incidental: [REMEMBER_ME, ONBOARDING_SKIP] },
  'e2e/completion-ux-auth-copy.spec.ts': { reason: 'error copy: every write it sends, its logins included, is refused or fulfilled locally' },
  'e2e/completion-ux-reports-layout.spec.ts': { reason: 'layout only, apart from its sign-in through the login form and dismissing the Reports onboarding', incidental: [REMEMBER_ME, ONBOARDING_SKIP] },
  'e2e/completion-ux01-public-pages.spec.ts': { reason: 'public pages, no writes' },
  'e2e/production-limits.spec.ts': { reason: 'limiter refusals (429); the writes it counts are not accepted. Apart from that, its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/production-mfa.spec.ts': { reason: 'its writes carry only a mailed code, a backup code or the password, and a changed one is refused (the refusals are asserted). Apart from that, its sign-in through the login form', incidental: [REMEMBER_ME] },
  'e2e/completion-fin18-monthly-trends.spec.ts': { reason: 'the months it reads are seeded in the database; its one browser write is the reports onboarding choice (Quick overview, then Save & Continue), setup it never reads back. Apart from that, its sign-in through the login form', incidental: [REMEMBER_ME, ONBOARDING_SKIP, WIDGET_CHOICE] },
};

const profile = process.argv.includes('--profile') ? process.argv[process.argv.indexOf('--profile') + 1] : 'test';
if (profile !== 'test' && profile !== 'production') throw new Error(`unknown --profile ${profile}`);
const selected = SPECS.filter((entry) => (entry.config === PRODUCTION) === (profile === 'production'));
const INVALID = 'mutation-invalid';
const KILLED_BY = 'mutation-killed-by';
const TARGET = 'mutation-target';
const REWRITE = 'mutation-rewrite';
/** Each spec's mutants write to their own output dir, so a later run cannot clear an earlier one's screenshots. */
const OUTPUT_ROOT = 'test-results/mutants';

/** An annotation's JSON description, or null when it is absent or not JSON. */
function parseNote(note) {
  if (!note?.description) return null;
  try { return JSON.parse(note.description); } catch { return null; }
}

function collectTests(suite, out = []) {
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      const annotations = [...(test.annotations ?? []), ...(test.results ?? []).flatMap((result) => result.annotations ?? [])];
      const find = (type) => annotations.find((note) => note.type === type);
      out.push({ title: spec.title, status: test.status, invalid: find(INVALID), killedBy: find(KILLED_BY),
        target: parseNote(find(TARGET)), rewrite: parseNote(find(REWRITE)) });
    }
  }
  for (const child of suite.suites ?? []) collectTests(child, out);
  return out;
}

function runMutants({ spec, config }) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pfa-mutants-'));
  const reportFile = path.join(dir, 'report.json');
  const result = spawnSync(process.execPath, [
    path.join(root, 'scripts/run-protected-tests.mjs'), 'database', 'playwright', 'test',
    '--config', config, '--project=chromium', '--grep', 'mutant:', '--retries=0', '--reporter=json',
    '--output', path.join(OUTPUT_ROOT, path.basename(spec, '.spec.ts')), spec,
  ], {
    cwd: root,
    env: { ...process.env, PFA_E2E_MUTATION: 'each-step', PW_REPORTER: 'json', PLAYWRIGHT_JSON_OUTPUT_NAME: reportFile },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  try {
    assertNormalExit(spec, result);
    let report;
    try {
      report = JSON.parse(readFileSync(reportFile, 'utf8'));
    } catch {
      throw new Error(`${spec}: Playwright produced no JSON report (exit ${result.status})`);
    }
    assertExitMatchesReport(spec, result.status, report);
    return report;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * The child ran to completion: not killed by a signal, not failed to start,
 * and exited 0 (all passed) or 1 (some failed). A report left behind by a
 * child that was then killed is not trusted.
 */
function assertNormalExit(spec, result) {
  if (result.error) throw new Error(`${spec}: Playwright could not run: ${result.error.message}`);
  if (result.signal) throw new Error(`${spec}: Playwright was terminated by ${result.signal}`);
  if (result.status !== 0 && result.status !== 1) throw new Error(`${spec}: Playwright exited abnormally (status ${result.status})`);
}

/** Exit 1 exactly when the report has a failure; otherwise the report is not this run's. */
function assertExitMatchesReport(spec, status, report) {
  const failures = (report.stats?.unexpected ?? 0) + (report.stats?.flaky ?? 0) + (report.errors ?? []).length;
  if ((status === 1) !== (failures > 0)) {
    throw new Error(`${spec}: Playwright exited ${status} but its report has ${failures} failure(s); the report does not describe this run`);
  }
}

let failed = false;

// Every spec under e2e/, in any subfolder, by its full path from the repository root.
const onDisk = readdirSync(path.join(root, 'e2e'), { recursive: true })
  .map((name) => String(name).split(path.sep).join('/'))
  .filter((name) => name.endsWith('.spec.ts') && !name.split('/').includes('node_modules'))
  .map((name) => `e2e/${name}`);
const classified = [...SPECS.map((entry) => entry.spec), ...Object.keys(NOT_MUTATED)];
for (const [spec, entry] of Object.entries(NOT_MUTATED)) {
  if (typeof entry?.reason !== 'string' || entry.reason.trim() === '') {
    console.error(`NO REASON ${spec}: a NOT_MUTATED entry must say why the spec has no mutant`);
    failed = true;
  }
  if (entry?.incidental !== undefined && !Array.isArray(entry.incidental)) {
    console.error(`MALFORMED ${spec}: incidental must be a list of { spec, step }`);
    failed = true;
  }
  for (const write of Array.isArray(entry?.incidental) ? entry.incidental : []) {
    const covering = SPECS.find((candidate) => candidate.spec === write?.spec);
    if (!covering?.mutants.some((mutant) => mutant.step === write.step)) {
      console.error(`UNCOVERED ${spec}: its incidental write's mutant ${write?.spec} > ${write?.step} is not in SPECS`);
      failed = true;
    }
  }
}
for (const spec of onDisk.filter((name) => !classified.includes(name))) {
  console.error(`UNCLASSIFIED ${spec}: add it to SPECS with its mutant IDs, or to NOT_MUTATED with the reason it has none`);
  failed = true;
}
for (const spec of classified.filter((name) => !onDisk.includes(name))) {
  console.error(`STALE    ${spec}: listed but not on disk`);
  failed = true;
}
for (const spec of classified.filter((name, index) => classified.indexOf(name) !== index)) {
  console.error(`DUPLICATE ${spec}: listed more than once`);
  failed = true;
}

/** A manifest path as mutants.ts writes it: the string, or the RegExp's literal. */
const pathText = (pattern) => (typeof pattern === 'string' ? pattern : String(pattern));
/** One mutant's identity, as the manifest and the mutation-target annotation both spell it. */
const identity = ({ journey, step, method, path: pattern, field }) => JSON.stringify([journey, step, method, pathText(pattern), field]);
const pathMatches = (pattern, pathname) => (typeof pattern === 'string' ? pattern === pathname : pattern.test(pathname));
/** The kill came from the expected request: same method and field, and a pathname the expected path matches. */
const rewroteExpected = (expected, rewrite) => !!rewrite && rewrite.method === expected.method &&
  rewrite.field === expected.field && typeof rewrite.pathname === 'string' && pathMatches(expected.path, rewrite.pathname);
for (const entry of selected) {
  const { spec } = entry;
  const report = runMutants(entry);
  if ((report.errors ?? []).length > 0) {
    console.error(`${spec}: Playwright reported ${report.errors.length} error(s) outside tests; mutants are not trustworthy.`);
    for (const error of report.errors) console.error(`  ${error.message?.split('\n')[0] ?? 'unknown error'}`);
    failed = true;
    continue;
  }
  const mutants = (report.suites ?? []).flatMap((suite) => collectTests(suite)).filter((test) => test.title.startsWith('mutant:'));
  if (mutants.length === 0) {
    console.error(`${spec}: no mutant tests were defined.`);
    failed = true;
    continue;
  }
  const expectedBy = new Map(entry.mutants.map((expected) => [identity(expected), expected]));
  const found = mutants.map((test) => (test.target ? identity(test.target) : `(no ${TARGET} annotation: ${test.title})`));
  const missing = [...expectedBy.keys()].filter((key) => !found.includes(key));
  const unexpected = found.filter((key, index) => !expectedBy.has(key) || found.indexOf(key) !== index);
  if (missing.length > 0 || unexpected.length > 0) {
    console.error(`${spec}: mutants do not match the manifest (journey, step, method, path, field)`);
    for (const key of missing) console.error(`  missing    ${key}`);
    for (const key of unexpected) console.error(`  unexpected ${key}`);
    failed = true;
  }
  for (const mutant of mutants) {
    const expected = mutant.target ? expectedBy.get(identity(mutant.target)) : undefined;
    if (mutant.invalid) {
      console.error(`INVALID  ${spec} > ${mutant.title}: ${mutant.invalid.description ?? 'mutation not applied'}`);
      failed = true;
      continue;
    }
    // "unexpected" = the mutant failed, which is the wanted outcome, but only
    // a failure the test attributed to the step's read-back counts.
    if (mutant.status === 'unexpected' && !mutant.killedBy) {
      console.error(`INVALID  ${spec} > ${mutant.title}: failed without read-back evidence (e.g. a timeout)`);
      failed = true;
      continue;
    }
    if (mutant.status === 'unexpected' && (!expected || !rewroteExpected(expected, mutant.rewrite))) {
      console.error(`INVALID  ${spec} > ${mutant.title}: killed, but not by the manifest's write (rewrote ${JSON.stringify(mutant.rewrite)})`);
      failed = true;
      continue;
    }
    const isKilled = mutant.status === 'unexpected';
    console.log(`${isKilled ? `KILLED   (${mutant.killedBy.description})` : 'SURVIVED'} ${spec} > ${mutant.title} (${mutant.status})`);
    if (!isKilled) failed = true;
  }
}
if (failed) {
  console.error('E2E mutation check FAILED: a mutant left its spec green, or the run was not valid.');
  process.exitCode = 1;
} else {
  console.log('E2E mutation check passed: every skipped or corrupted write turned its spec red.');
}
