// QA-01c (Codex G3 on #77): the write-ledger gate must not pass a write it never
// attributed, nor credit a mutant with a write shape another project sent.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ledgerErrors } from '../e2e-exempt-writes.mjs';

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
