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
 * Each mutation-checked spec, and the exact mutant IDs (submit step names) it
 * must yield: a mutant that disappears (its test reverted to plain `test`, or
 * its step dropped from `corrupt`) fails the check, as does an unexpected one.
 */
const SPECS = [
  { spec: 'e2e/completion-r12-holdings-currency.spec.ts', config: COMPLETION, mutants: ['zmw-opening'] },
  { spec: 'e2e/completion-r13-bond-entry.spec.ts', config: COMPLETION, mutants: ['grz-bond'] },
  { spec: 'e2e/completion-r13-grz-evidence.spec.ts', config: COMPLETION, mutants: ['grz-bond', 'acquisition-evidence'] },
  { spec: 'e2e/completion-r13-holding-delete.spec.ts', config: COMPLETION, mutants: ['holding-opening'] },
  { spec: 'e2e/completion-r13-sip-plan.spec.ts', config: COMPLETION, mutants: ['sip-plan'] },
  { spec: 'e2e/journey-first-household.spec.ts', config: COMPLETION, mutants: ['transaction', 'budget'] },
  { spec: 'e2e/accounts.spec.ts', config: SMOKE, mutants: ['account'] },
  { spec: 'e2e/transactions.spec.ts', config: SMOKE, mutants: ['transaction'] },
  { spec: 'e2e/budget.spec.ts', config: SMOKE, mutants: ['budget-limit'] },
  { spec: 'e2e/organization.spec.ts', config: SMOKE, mutants: ['tag-edit'] },
  { spec: 'e2e/goals.spec.ts', config: SMOKE, mutants: ['goal'] },
  { spec: 'e2e/recurring.spec.ts', config: SMOKE, mutants: ['recurring-create'] },
  { spec: 'e2e/completion-ah13-shared-views.spec.ts', config: COMPLETION, mutants: ['shared-view'] },
  { spec: 'e2e/completion-fin17-summary-refresh.spec.ts', config: COMPLETION, mutants: ['transaction'] },
  { spec: 'e2e/completion-r02.spec.ts', config: COMPLETION, mutants: ['household'] },
  { spec: 'e2e/completion-r02-defaults.spec.ts', config: COMPLETION, mutants: ['transaction'] },
  { spec: 'e2e/completion-r04-shared-owner.spec.ts', config: COMPLETION, mutants: ['shared-account'] },
  { spec: 'e2e/completion-r04-transaction-rule.spec.ts', config: COMPLETION, mutants: ['rule', 'privacy-edit'] },
  { spec: 'e2e/completion-r05-notification-recap.spec.ts', config: COMPLETION, mutants: ['recap-day'] },
  { spec: 'e2e/completion-r05-personal-preferences.spec.ts', config: COMPLETION, mutants: ['preferences'] },
  { spec: 'e2e/completion-r08-reconcile-balance.spec.ts', config: COMPLETION, mutants: ['card'] },
  { spec: 'e2e/completion-r08-split-save.spec.ts', config: COMPLETION, mutants: ['cash expense', 'credit expense'] },
  { spec: 'e2e/completion-r20.spec.ts', config: COMPLETION, mutants: ['expense'] },
  { spec: 'e2e/completion-r05-report-preferences.spec.ts', config: COMPLETION, mutants: ['hide-category'] },
  { spec: 'e2e/completion-imp01-import-wizard.spec.ts', config: COMPLETION, mutants: ['import-execute'] },
  { spec: 'e2e/completion-ops012-thandi-local.spec.ts', config: COMPLETION, mutants: ['thandi-chat'] },
  { spec: 'e2e/completion-ah05-invitations.spec.ts', config: COMPLETION, mutants: ['invite'] },
  { spec: 'e2e/completion-ah05-membership.spec.ts', config: COMPLETION, mutants: ['invite'] },
  { spec: 'e2e/completion-r13-trade-fees.spec.ts', config: COMPLETION, mutants: ['buy'] },
  { spec: 'e2e/completion-r13-opening-retry.spec.ts', config: COMPLETION, mutants: ['custody-account'] },
  { spec: 'e2e/production-csrf.spec.ts', config: PRODUCTION, mutants: ['account', 'register'] },
  { spec: 'e2e/production-mail-links.spec.ts', config: PRODUCTION, mutants: ['register'] },
];

/**
 * Specs with no mutant, and why (QA-01 R20.2 re-list, 28 Nov 2026). A corrupt
 * mutant needs a write the browser sends with a body field the server stores
 * and accepts changed; these have none. Every e2e/*.spec.ts must be in SPECS
 * or here: a spec in neither list fails the check (a new write could otherwise
 * ship with no mutant), and so does an entry whose file no longer exists.
 */
const NOT_MUTATED = {
  'e2e/auth.spec.ts': 'sign-in and navigation only; a changed credential is refused, so no write is accepted',
  'e2e/dashboard.spec.ts': 'read-only',
  'e2e/investments.spec.ts': 'read-only (the add-holding dialog is opened, not saved)',
  'e2e/reports.spec.ts': 'read-only',
  'e2e/completion-ah08-account-erasure.spec.ts': 'the erasure sends only the password and the typed word DELETE; any change to either is refused',
  'e2e/completion-ah11-mfa-grace.spec.ts': 'sign-in only; the grace is seeded in the database',
  'e2e/completion-c2-credentials.spec.ts': 'every write is a refusal by design (wrong step-up, wrong current password, wrong login); the one success is a login, which a changed field turns into a refusal',
  'e2e/completion-new25-investment-tabs.spec.ts': 'read-only',
  'e2e/completion-new37-browser.spec.ts': 'read-only: data is seeded in the database; it reads the clipboard, the greeting, transfer labels and two CSV downloads, and its goal-wizard check asserts that nothing is sent',
  'e2e/completion-r01.spec.ts': 'its writes go through APIRequestContext, which page routes never see, and the revoke is a DELETE with no body',
  'e2e/completion-r04-recurring-lifecycle.spec.ts': 'pause sends no body; skip sends only occurrenceDate, which is never stored (a changed date is a no-op or a 409)',
  'e2e/completion-r04-recurring-upcoming.spec.ts': 'read-only; the rules are seeded in the database',
  'e2e/completion-r10-budget-preview.spec.ts': 'the apply is re-derived on the server, which answers 409 to any changed suggestion, so a corrupted write is never accepted',
  'e2e/completion-r18-controls.spec.ts': 'control inventory; its checks open and close controls without saving',
  'e2e/completion-r18-layout.spec.ts': 'layout only',
  'e2e/completion-ux-auth-copy.spec.ts': 'error copy: every write it sends is refused or fulfilled locally',
  'e2e/completion-ux-reports-layout.spec.ts': 'layout only',
  'e2e/completion-ux01-public-pages.spec.ts': 'public pages, no writes',
  'e2e/production-limits.spec.ts': 'limiter refusals (429); the writes it counts are not accepted',
  'e2e/production-mfa.spec.ts': 'its writes carry only a mailed code, a backup code or the password, and a changed one is refused (the refusals are asserted)',
  'e2e/completion-fin18-monthly-trends.spec.ts': 'the months it reads are seeded in the database; its one browser write is the reports onboarding choice, setup it never reads back',
};

const profile = process.argv.includes('--profile') ? process.argv[process.argv.indexOf('--profile') + 1] : 'test';
if (profile !== 'test' && profile !== 'production') throw new Error(`unknown --profile ${profile}`);
const selected = SPECS.filter((entry) => (entry.config === PRODUCTION) === (profile === 'production'));
const INVALID = 'mutation-invalid';
const KILLED_BY = 'mutation-killed-by';
/** Each spec's mutants write to their own output dir, so a later run cannot clear an earlier one's screenshots. */
const OUTPUT_ROOT = 'test-results/mutants';

function collectTests(suite, out = []) {
  for (const spec of suite.specs ?? []) {
    for (const test of spec.tests ?? []) {
      const annotations = [...(test.annotations ?? []), ...(test.results ?? []).flatMap((result) => result.annotations ?? [])];
      out.push({ title: spec.title, status: test.status,
        invalid: annotations.find((note) => note.type === INVALID), killedBy: annotations.find((note) => note.type === KILLED_BY) });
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

const onDisk = readdirSync(path.join(root, 'e2e')).filter((name) => name.endsWith('.spec.ts')).map((name) => `e2e/${name}`);
const classified = [...SPECS.map((entry) => entry.spec), ...Object.keys(NOT_MUTATED)];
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

/** The step name in a mutant title ("mutant: corrupt <step> submit", e2e/utils/mutants.ts). */
const MUTANT_TITLE = /^mutant: corrupt (.+) submit$/;
const sameIds = (a, b) => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());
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
  const ids = mutants.map((test) => MUTANT_TITLE.exec(test.title)?.[1] ?? test.title);
  if (!sameIds(ids, entry.mutants)) {
    console.error(`${spec}: mutants ${JSON.stringify([...ids].sort())}, expected exactly ${JSON.stringify([...entry.mutants].sort())}`);
    failed = true;
  }
  for (const mutant of mutants) {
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
