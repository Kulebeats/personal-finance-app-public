// QA-01c (Codex G3 on #77): the write-ledger gate must not pass a write it never
// attributed, nor credit a mutant with a write shape another project sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ledgerErrors, rewroteExpected } from '../e2e-exempt-writes.mjs';

const EXEMPT = 'e2e/dashboard.spec.ts';
const MUTATED = 'e2e/reports-setup.spec.ts';
const LOGIN = { method: 'POST', path: '/api/auth/login', keys: { email: 'refused if changed' } };
const ran = (spec, project = 'chromium') => ({ kind: 'ran', spec, title: 't', test: 't', project });
const write = (spec, method, pathname, keys, project = 'chromium') =>
  ({ kind: 'write', spec, title: spec ? 't' : null, test: spec ? 't' : null, method, pathname, keys, via: 'browser', project });

test('an accepted write no test owns fails the gate', () => {
  const entries = [ran(EXEMPT), write(EXEMPT, 'POST', '/api/auth/login', ['email']),
    write(null, 'DELETE', '/api/accounts/1', [])];
  const errors = ledgerErrors(entries, { [EXEMPT]: { reason: 'r', writes: [LOGIN] } }, [EXEMPT], []);
  assert.ok(errors.some((error) => error.startsWith('UNOWNED')), JSON.stringify(errors));
});

test('a cover is credited only by the mutant step of the project mutants run in', () => {
  const SAVE = { method: 'PATCH', path: '/api/settings/report-widgets', keys: {
    flag: { spec: MUTATED, step: 'setup' }, core: { spec: MUTATED, step: 'core' } } };
  const specs = [{ spec: MUTATED, mutants: [
    { journey: 'j', step: 'setup', method: 'PATCH', path: '/api/settings/report-widgets', field: 'flag' },
    { journey: 'j', step: 'core', method: 'PATCH', path: '/api/settings/report-widgets', field: 'core' },
  ] }];
  const step = (name, keys, project) => ({ kind: 'step', spec: MUTATED, title: 'j', step: name, method: 'PATCH',
    pathname: '/api/settings/report-widgets', keys, project });
  const entries = [ran(EXEMPT), ran(MUTATED), ran(MUTATED, 'phone'),
    write(EXEMPT, 'PATCH', '/api/settings/report-widgets', ['core', 'flag']),
    // Only the phone project sent the full shape; the chromium journey the mutants run in sent one key.
    step('setup', ['core', 'flag'], 'phone'), step('core', ['core', 'flag'], 'phone'),
    step('setup', ['flag'], 'chromium'), step('core', ['flag'], 'chromium')];
  const errors = ledgerErrors(entries, { [EXEMPT]: { reason: 'r', writes: [SAVE] } }, [EXEMPT, MUTATED], specs);
  assert.ok(errors.some((error) => error.startsWith('MISMATCHED COVER')), JSON.stringify(errors));
});

test('the chromium step with the declared shape still credits the cover', () => {
  const SAVE = { method: 'PATCH', path: '/api/x', keys: { flag: { spec: MUTATED, step: 'setup' } } };
  const specs = [{ spec: MUTATED, mutants: [{ journey: 'j', step: 'setup', method: 'PATCH', path: '/api/x', field: 'flag' }] }];
  const entries = [ran(EXEMPT), ran(MUTATED), write(EXEMPT, 'PATCH', '/api/x', ['flag']),
    { kind: 'step', spec: MUTATED, title: 'j', step: 'setup', method: 'PATCH', pathname: '/api/x', keys: ['flag'], project: 'chromium' }];
  assert.deepEqual(ledgerErrors(entries, { [EXEMPT]: { reason: 'r', writes: [SAVE] } }, [EXEMPT, MUTATED], specs), []);
});

const REPORT_PATH = '/api/settings/report-widgets';
const SETUP_MUTANT = { journey: 'setup journey', step: 'save', method: 'PATCH', path: REPORT_PATH, field: 'flag' };
const SAVE_KEYS = { flag: { spec: MUTATED, step: 'save' }, core: 'fixture reason' };
const SAVE_EXEMPTIONS = { [EXEMPT]: { reason: 'r', writes: [{ method: 'PATCH', path: REPORT_PATH, keys: SAVE_KEYS }] } };
const SAVE_REWRITE = { method: 'PATCH', pathname: REPORT_PATH, field: 'flag' };

test('a full Chromium ledger write cannot lend its shape to the actual mutant rewrite', () => {
  const entries = [ran(EXEMPT), ran(MUTATED), write(EXEMPT, 'PATCH', REPORT_PATH, ['flag', 'core']),
    { kind: 'step', spec: MUTATED, title: SETUP_MUTANT.journey, step: SETUP_MUTANT.step, method: 'PATCH',
      pathname: REPORT_PATH, keys: ['flag', 'core'], project: 'chromium' }];
  const specs = [{ spec: MUTATED, mutants: [SETUP_MUTANT] }];
  assert.deepEqual(ledgerErrors(entries, SAVE_EXEMPTIONS, [EXEMPT, MUTATED], specs), []);
  assert.equal(rewroteExpected(SETUP_MUTANT, { ...SAVE_REWRITE, keys: ['flag'] }, MUTATED, SAVE_EXEMPTIONS), false);
});

test('the actual mutant rewrite can match the exempt keys in a different order', () => {
  assert.equal(rewroteExpected(SETUP_MUTANT, { ...SAVE_REWRITE, keys: ['core', 'flag'] }, MUTATED, SAVE_EXEMPTIONS), true);
});

test('a covering mutant needs exact and well-formed rewrite keys', () => {
  for (const keys of [undefined, null, 'core,flag', [false, 'flag'], ['flag', 'core', 'flag'], ['flag', 'core', 'extra']]) {
    const rewrite = keys === undefined ? SAVE_REWRITE : { ...SAVE_REWRITE, keys };
    assert.equal(rewroteExpected(SETUP_MUTANT, rewrite, MUTATED, SAVE_EXEMPTIONS), false, JSON.stringify(rewrite));
  }
});

test('a covering mutant must match every exempt write that credits it', () => {
  const exemptions = {
    ...SAVE_EXEMPTIONS,
    'e2e/another-exempt.spec.ts': { reason: 'r', writes: [{ method: 'PATCH', path: REPORT_PATH,
      keys: { ...SAVE_KEYS, optional: 'fixture reason' } }] },
  };
  assert.equal(rewroteExpected(SETUP_MUTANT, { ...SAVE_REWRITE, keys: ['flag', 'core'] }, MUTATED, exemptions), false);
});

test('a mutant that covers no exemptions keeps the existing rewrite binding check', () => {
  const expected = { ...SETUP_MUTANT, step: 'different-step', bind: 'accountId' };
  const rewrite = { ...SAVE_REWRITE, bound: { field: 'accountId', value: 'fixture-id', expected: 'fixture-id' } };
  assert.equal(rewroteExpected(expected, rewrite, MUTATED, SAVE_EXEMPTIONS), true);
  assert.equal(rewroteExpected(expected, { ...rewrite, bound: { ...rewrite.bound, value: 'other-id' } }, MUTATED, SAVE_EXEMPTIONS), false);
});
