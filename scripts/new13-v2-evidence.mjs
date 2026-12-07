import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, writeFileSync } from 'node:fs';
import { STATUS_CODES } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const REPOSITORY = 'Kulebeats/personal-finance-app-public';
export const BASE = '6096c39b497584f35a9d7ba9a1ad4d12f0c68a99';
export const HEAD_REF = 'codex/new13-v2-evidence-dec04';
export const LABEL = 'new13-v2-selective-evidence';
export const FILE = 'server/modules/budgets/__tests__/completion-fin06.shared-fx-resolver.realdb.integration.test.ts';
export const BLOB = '6d7caed9cfbd06542d32b763be06a6fe3779bfab';
export const SUITE = 'FIN-06 Budgets, the transaction summary and Reports share one FX resolution';
export const CASES = [
  ['manual', 'NEW-13 ignores a positive shared rate labelled manual without an eligible provider observation'],
  ['yahoo', 'NEW-13 ignores a positive shared rate labelled yahoo_finance without an eligible provider observation'],
  ['observation', 'NEW-13 uses a trusted observation when an unverified same-day shared row occupies the pair'],
];
const SIBLINGS = 12;
const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const alternation = CASES.map(([, title]) => escape(title)).join('|');
export const SELECTOR = `^(?:${escape(FILE.slice('server/'.length))} )?${escape(SUITE)} (?:${alternation})$`;

const sha = /^[a-f0-9]{40}$/;
const numeric = /^[1-9][0-9]*$/;
export function admit(event, env, head, parents, entry, workingBlob) {
  const pr = event?.pull_request;
  const runId = `ci${env.GITHUB_RUN_ID}a${env.GITHUB_RUN_ATTEMPT}`;
  if (env.GITHUB_ACTIONS !== 'true' || env.GITHUB_EVENT_NAME !== 'pull_request' ||
    event?.action !== 'opened' || !pr || pr.state !== 'open' || pr.draft !== true ||
    !Number.isSafeInteger(pr.number) || pr.number <= 0 || env.GITHUB_REF !== `refs/pull/${pr.number}/merge` ||
    ![env.GITHUB_REPOSITORY, event.repository?.full_name, pr.head?.repo?.full_name, pr.base?.repo?.full_name]
      .every(repo => repo === REPOSITORY) ||
    env.GITHUB_HEAD_REF !== HEAD_REF || pr.head?.ref !== HEAD_REF || env.GITHUB_BASE_REF !== 'main' || pr.base?.ref !== 'main' ||
    !Array.isArray(pr.labels) || !sha.test(pr.head?.sha ?? '') || pr.base?.sha !== BASE ||
    !sha.test(head) || head !== env.GITHUB_SHA || parents.length !== 2 || parents[0] !== BASE || parents[1] !== pr.head.sha ||
    !numeric.test(env.GITHUB_RUN_ID ?? '') || env.GITHUB_RUN_ATTEMPT !== '1' || env.TEST_RUN_ID !== runId ||
    !env.RUNNER_TEMP || env.TEST_TARGET !== undefined || env.TEST_TARGET_MANIFEST !== resolve(env.RUNNER_TEMP, 'pfa-verify-target.json') ||
    entry !== `100644 blob ${BLOB}\t${FILE}` || workingBlob !== BLOB) return null;
  return { runId, database: `pfa_ci_verify_${runId}_test`, labelled: pr.labels.some(label => label?.name === LABEL) };
}

const portablePath = file => file?.replaceAll('\\', '/');
const blocked = report => ({ report });
const errors = task => task?.result?.errors ?? [];
const clean = task => Array.isArray(errors(task)) && errors(task).length === 0;
function hasFrame(error, file, line) {
  if (typeof error?.stack !== 'string') return false;
  const target = `(?:file://)?${escape(portablePath(file))}:${line}:\\d+`;
  const frame = new RegExp(`^\\s*at (?:${target}|[^()\\r\\n]+ \\(${target}\\))\\s*$`);
  return error.stack.split(/\r?\n/).some(text => frame.test(portablePath(text)));
}

function caseOutcome(test, id, file) {
  const { state, hooks } = test.result ?? {};
  if (hooks?.beforeEach !== 'pass') return 'case-setup-unconfirmed';
  if (hooks?.afterEach !== 'pass') return 'case-teardown-unconfirmed';
  if (state === 'pass' && clean(test)) return 'passed';
  if (state !== 'fail' || !Array.isArray(errors(test)) || errors(test).length !== 1) return 'unclassified';
  const [error] = errors(test);
  if (id !== 'observation') {
    if (error?.name === 'AssertionError' && /^expected 200 to be 422(?: \/\/ Object\.is equality)?$/.test(error.message) &&
      hasFrame(error, file, 113) && hasFrame(error, file, 197)) return 'post-insert-reader-200-expected-422';
    return 'unclassified';
  }
  if (!hasFrame(error, file, 210)) return 'unclassified';
  if (error?.name === 'Error' && error.message === `expected 200 "${STATUS_CODES[200]}", got 422 "${STATUS_CODES[422]}"` &&
    hasFrame(error, file, 102)) return 'after-observation-progress-422-expected-200';
  if (error?.name === 'AssertionError' && hasFrame(error, file, 103) &&
    /["']?amount["']?\s*:\s*["']135\.00["']/.test(error.actual) && /["']?currency["']?\s*:\s*["']ZMW["']/.test(error.actual) &&
    /["']?amount["']?\s*:\s*["']37\.50["']/.test(error.expected) && /["']?currency["']?\s*:\s*["']ZMW["']/.test(error.expected)) {
    return 'after-observation-progress-135-expected-37-50';
  }
  return 'unclassified';
}

export function inspectRun(modules, unhandled, reason, exactFile) {
  if (!Array.isArray(modules) || modules.length !== 1 || !Array.isArray(unhandled) || !['passed', 'failed'].includes(reason)) {
    return blocked('runner-shape-unconfirmed');
  }
  if (unhandled.length) return blocked('unhandled-error');
  const file = modules[0]?.task;
  const suite = file?.tasks?.[0];
  if (portablePath(file?.filepath) !== portablePath(exactFile) || file?.tasks?.length !== 1 || suite?.type !== 'suite' || suite.name !== SUITE) {
    return blocked('fixture-shape-unconfirmed');
  }
  if (!clean(file)) return blocked('file-error');
  if (suite.result?.hooks?.beforeAll !== 'pass') return blocked('suite-setup-unconfirmed');
  if (suite.result?.hooks?.afterAll !== 'pass') return blocked('suite-teardown-unconfirmed');
  if (!clean(suite)) return blocked('suite-error');
  const tests = suite.tasks;
  if (!Array.isArray(tests) || tests.length !== CASES.length + SIBLINGS ||
    tests.some(test => test?.type !== 'test' || typeof test.name !== 'string') ||
    new Set(tests.map(test => test.name)).size !== tests.length) return blocked('fixture-shape-unconfirmed');
  const selected = CASES.map(([, title]) => tests.find(test => test.name === title));
  const skipped = tests.filter(test => !selected.includes(test));
  if (selected.some(test => !test || !['pass', 'fail'].includes(test.result?.state)) ||
    skipped.length !== SIBLINGS || skipped.some(test => test.mode !== 'skip' ||
      (test.result !== undefined && test.result.state !== 'skip') || !clean(test))) return blocked('selection-unconfirmed');
  const failed = selected.some(test => test.result.state === 'fail');
  if (failed !== (reason === 'failed')) return blocked('runner-status-disagrees');
  return { report: 'selected', reason, skipped: SIBLINGS,
    outcomes: CASES.map(([id], index) => caseOutcome(selected[index], id, exactFile)) };
}

export default class EvidenceReporter {
  onTestRunEnd(modules, unhandled, reason) {
    const file = resolve(process.env.GITHUB_WORKSPACE, FILE);
    const summary = inspectRun(modules, unhandled, reason, file);
    writeFileSync(process.env.NEW13_EVIDENCE_REPORT, JSON.stringify(summary), { flag: 'wx', mode: 0o600 });
  }
}

const refusalCodes = new Set(['runner-shape-unconfirmed', 'unhandled-error', 'fixture-shape-unconfirmed', 'file-error',
  'suite-setup-unconfirmed', 'suite-teardown-unconfirmed', 'suite-error', 'selection-unconfirmed', 'runner-status-disagrees']);
const common = ['passed', 'case-setup-unconfirmed', 'case-teardown-unconfirmed', 'unclassified'];
export function receiptLines(report, runnerExit) {
  if (![0, 1].includes(runnerExit)) return ['REFUSED runner did not finish normally'];
  if (refusalCodes.has(report?.report) && Object.keys(report).length === 1) return [`REFUSED ${report.report}`];
  if (report?.report !== 'selected' || Object.keys(report).length !== 4 || report.skipped !== SIBLINGS ||
    report.reason !== (runnerExit === 0 ? 'passed' : 'failed') || !Array.isArray(report.outcomes) ||
    report.outcomes.length !== CASES.length || report.outcomes.some((value, index) => ![
      ...common, ...(index < 2 ? ['post-insert-reader-200-expected-422'] :
        ['after-observation-progress-422-expected-200', 'after-observation-progress-135-expected-37-50']),
    ].includes(value)) || (runnerExit === 0) !== report.outcomes.every(value => value === 'passed')) {
    return ['REFUSED invalid or inconsistent selector report'];
  }
  const outcomes = report.outcomes.map((value, index) => `${CASES[index][0]} ${value}`);
  return ['selected 3; skipped 12 siblings', ...outcomes,
    report.outcomes.some(value => ['unclassified', 'case-setup-unconfirmed', 'case-teardown-unconfirmed'].includes(value))
      ? 'HOLD a selected case origin or lifecycle is unconfirmed' : 'observed selected case outcomes'];
}

async function guard(env) {
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  if (!env.GITHUB_WORKSPACE || git('rev-parse', '--show-toplevel') !== resolve(env.GITHUB_WORKSPACE)) return false;
  const head = git('rev-parse', '--verify', 'HEAD^{commit}');
  const parents = git('cat-file', '-p', head).split('\n\n', 1)[0].split('\n')
    .filter(line => line.startsWith('parent ')).map(line => line.slice(7));
  const event = JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8'));
  if (!lstatSync(FILE).isFile()) return false;
  const admitted = admit(event, env, head, parents, git('ls-tree', '--full-tree', head, '--', FILE),
    git('hash-object', '--no-filters', '--', FILE));
  if (!admitted) return false;
  const { parseConnection, prepareTestEnvironment, verifyDatabaseTarget } = await import('../server/testing/test-target.mjs');
  if (env.PFA_TEST_MODE !== 'database') return false;
  const { target } = prepareTestEnvironment(env);
  const connection = parseConnection(env.TEST_DATABASE_URL);
  if (target.host !== '127.0.0.1' || target.port !== 55432 || target.runId !== admitted.runId ||
    target.database !== admitted.database || connection.database !== admitted.database || target.server || target.redis) return false;
  await verifyDatabaseTarget(env);
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [command, argument, status] = process.argv.slice(2);
  try {
    if (command === 'pattern') console.log(SELECTOR);
    else if (command === 'guard') process.exitCode = (await guard(process.env)) ? 0 : 1;
    else if (command === 'receipt') {
      const report = JSON.parse(readFileSync(argument, 'utf8'));
      for (const line of receiptLines(report, Number(status))) console.log(`NEW-13 V2 ${line}`);
    } else process.exitCode = 1;
  } catch {
    if (command === 'receipt') console.log('NEW-13 V2 REFUSED unreadable selector report');
    process.exitCode = 1;
  }
}
