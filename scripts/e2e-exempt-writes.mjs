/**
 * QA-01 / R20.2: the writes an exempt spec sends, against the writes its
 * NOT_MUTATED entry declares (scripts/e2e-mutation-check.mjs).
 *
 * A declared write is its method, its path (a string, or a RegExp tested
 * against the pathname) and every top-level key of its JSON body. Each key is
 * either covered by a mutant elsewhere, as `{ spec, step }` (that mutant must
 * corrupt the same method and path, in a field under that key), or carries the
 * reason no mutant can corrupt it (a non-empty string).
 *
 * `declaredWriteErrors` checks the declarations alone. `ledgerErrors` checks
 * them against the accepted writes CI recorded (e2e/utils/write-ledger.ts):
 * every exempt spec must have run; every write it had accepted must be
 * declared with exactly the key set it sent; every declared write must have
 * been seen with that key set;
 * each covering mutant's own submit step must have had a write of the same
 * method, path and key set accepted; and every spec file that ran must be
 * classified.
 * `rewroteExpected` also checks the actual mutant rewrite against the key set
 * of every exempt write that credits it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const pathText = (pattern) => (typeof pattern === 'string' ? pattern : String(pattern));
const pathMatches = (pattern, pathname) => (typeof pattern === 'string' ? pattern === pathname : pattern.test(pathname));
const describe = (write) => `${write.method} ${pathText(write.path)}`;

/** One key's coverage problem, or null when its mutant corrupts this write in a field under the key. */
function coverageError(spec, write, key, cover, specs) {
  if (typeof cover === 'string') {
    return cover.trim() === '' ? `NO REASON ${spec}: ${describe(write)} key "${key}" needs a mutant or a reason` : null;
  }
  if (!cover || typeof cover.spec !== 'string' || typeof cover.step !== 'string') {
    return `MALFORMED ${spec}: ${describe(write)} key "${key}" must be { spec, step } or a reason`;
  }
  const mutant = specs.find((entry) => entry.spec === cover.spec)?.mutants.find((candidate) => candidate.step === cover.step);
  if (!mutant) return `UNCOVERED ${spec}: ${describe(write)} key "${key}": mutant ${cover.spec} > ${cover.step} is not in SPECS`;
  const isSameWrite = mutant.method === write.method && pathText(mutant.path) === pathText(write.path);
  const isUnderKey = typeof mutant.field === 'string' && mutant.field.split('.')[0] === key;
  if (!isSameWrite || !isUnderKey) {
    return `UNCOVERED ${spec}: ${describe(write)} key "${key}": mutant ${cover.spec} > ${cover.step} corrupts ` +
      `${mutant.method} ${pathText(mutant.path)} field "${mutant.field}", not this write's "${key}"`;
  }
  return null;
}

/** Problems in the NOT_MUTATED write declarations themselves. */
export function declaredWriteErrors(notMutated, specs) {
  const errors = [];
  for (const [spec, entry] of Object.entries(notMutated)) {
    if (entry?.writes === undefined) continue;
    if (!Array.isArray(entry.writes)) {
      errors.push(`MALFORMED ${spec}: writes must be a list of { method, path, keys }`);
      continue;
    }
    for (const write of entry.writes) {
      if (typeof write?.method !== 'string' || !(typeof write.path === 'string' || write.path instanceof RegExp) ||
        !write.keys || typeof write.keys !== 'object') {
        errors.push(`MALFORMED ${spec}: a write must be { method, path, keys }`);
        continue;
      }
      for (const [key, cover] of Object.entries(write.keys)) {
        const error = coverageError(spec, write, key, cover, specs);
        if (error) errors.push(error);
      }
    }
  }
  return errors;
}

/**
 * An APIRequestContext write (`page.request.post(...)`, `context.request.delete(...)`,
 * the `request` fixture) bypasses browser routing, so the ledger sees it only when the
 * spec sends it through `ledgerRequest` (e2e/utils/write-ledger.ts). An exempt spec's
 * writes are checked only through the ledger, so it must send none any other way.
 */
const DIRECT_WRITE = /\brequest\s*\.\s*(post|put|patch|delete|fetch)\s*\(/g;

export function directWriteErrors(notMutated, root) {
  const errors = [];
  for (const spec of Object.keys(notMutated)) {
    let source;
    try {
      source = readFileSync(path.join(root, spec), 'utf8');
    } catch {
      continue; // The on-disk check reports a missing file.
    }
    for (const match of source.matchAll(DIRECT_WRITE)) {
      const line = source.slice(0, match.index).split('\n').length;
      errors.push(`DIRECT WRITE ${spec}:${line}: request.${match[1]}() bypasses the write ledger; ` +
        'send it through ledgerRequest (e2e/utils/write-ledger.ts) so the gate checks it');
    }
  }
  return errors;
}

/** Every ledger line CI wrote under `dir` (one JSON object per line, one file per worker). */
export function readLedger(dir) {
  let files;
  try {
    files = readdirSync(dir).filter((name) => name.endsWith('.jsonl'));
  } catch {
    throw new Error(`no write ledger at ${dir}: were the e2e runs started with PFA_E2E_WRITE_LEDGER?`);
  }
  if (files.length === 0) throw new Error(`the write ledger at ${dir} is empty`);
  return files.flatMap((name) => readFileSync(path.join(dir, name), 'utf8').split('\n')
    .filter((line) => line.trim() !== '')
    .map((line, index) => {
      try { return JSON.parse(line); } catch { throw new Error(`${name}:${index + 1} is not JSON`); }
    }));
}

const sameKeys = (left, right) => JSON.stringify([...left].sort()) === JSON.stringify([...right].sort());

/** The kill came from the manifest's write and matches the key set of every exemption it covers. */
export const rewroteExpected = (expected, rewrite, spec, notMutated) => !!rewrite && rewrite.method === expected.method &&
  rewrite.field === expected.field && typeof rewrite.pathname === 'string' && pathMatches(expected.path, rewrite.pathname) &&
  boundAsExpected(expected, rewrite) && matchesExemptKeys(spec, expected.step, rewrite.keys, notMutated);

function matchesExemptKeys(spec, step, keys, notMutated) {
  for (const entry of Object.values(notMutated)) {
    if (!Array.isArray(entry?.writes)) continue;
    for (const write of entry.writes) {
      const declaredKeys = Object.keys(write?.keys ?? {});
      const creditsMutant = declaredKeys.some((key) => {
        const cover = write.keys[key];
        return cover?.spec === spec && cover.step === step;
      });
      if (creditsMutant && (!Array.isArray(keys) || !keys.every((key) => typeof key === 'string') || !sameKeys(keys, declaredKeys))) {
        return false;
      }
    }
  }
  return true;
}

/** A bound mutant's rewritten request carried the journey's own record id; an unbound one claims no binding. */
function boundAsExpected(expected, rewrite) {
  if (!expected.bind) return rewrite.bound === undefined;
  const bound = rewrite.bound;
  return !!bound && bound.field === expected.bind && typeof bound.value === 'string' && bound.value !== '' &&
    bound.value === bound.expected;
}

/** The Playwright project the mutation run corrupts its steps in (e2e-mutation-check.mjs --project). */
export const MUTATION_PROJECT = 'chromium';

/**
 * A declared write's covering mutants must each corrupt a write of the same
 * shape (method, path and key set): the mutant's own submit step, in a normal
 * run of the project the mutants run in, must have had such a write accepted
 * (the ledger's `step` lines). A mutant on a different write to the same
 * endpoint (the gallery's one-switch PATCH credited for the onboarding's Save &
 * Continue) proves nothing about it, even when its journey sends both; nor does
 * the same step in another project (the phone journey), which no mutant runs.
 */
function coverShapeErrors(entries, spec, write, specs) {
  const errors = [];
  const declaredKeys = Object.keys(write.keys);
  for (const [key, cover] of Object.entries(write.keys)) {
    if (typeof cover === 'string') continue;
    const mutant = specs.find((entry) => entry.spec === cover?.spec)?.mutants.find((candidate) => candidate.step === cover?.step);
    if (!mutant) continue; // declaredWriteErrors reports it.
    const isSameShape = entries.some((line) => line.kind === 'step' && line.project === MUTATION_PROJECT &&
      line.spec === cover.spec && line.title === mutant.journey && line.step === cover.step && line.method === write.method && pathMatches(write.path, line.pathname) &&
      sameKeys(line.keys ?? [], declaredKeys));
    if (!isSameShape) {
      errors.push(`MISMATCHED COVER ${spec}: ${describe(write)} key "${key}" is credited to ${cover.spec} > ${cover.step}, ` +
        `but that step's own accepted write was never ${write.method} with keys [${[...declaredKeys].sort().join(', ')}]`);
    }
  }
  return errors;
}

/** The exempt specs' recorded writes against their declarations; also every spec file that ran must be classified. */
export function ledgerErrors(entries, notMutated, classified, specs) {
  const errors = [];
  const ran = new Set(entries.filter((entry) => entry.kind === 'ran').map((entry) => entry.spec));
  for (const spec of [...ran].filter((name) => !classified.includes(name)).sort()) {
    errors.push(`UNCLASSIFIED ${spec}: Playwright ran it, but it is in neither SPECS nor NOT_MUTATED`);
  }
  // The ledger names a write's test from when it was sent; a write sent while no
  // test was running cannot be checked against any spec's declarations.
  for (const write of entries.filter((line) => line.kind === 'write' && !line.spec)) {
    errors.push(`UNOWNED  ${write.method} ${write.pathname}: accepted while no test was running, so no spec's declarations check it`);
  }
  for (const [spec, entry] of Object.entries(notMutated)) {
    if (!ran.has(spec)) {
      // An opt-in spec (OPT_IN_SPEC in e2e-mutation-check.mjs) runs only in its own
      // workflow, never in the recorded runs; its declarations are checked on their own.
      if (typeof entry?.optIn === 'string') continue;
      errors.push(`NOT RUN  ${spec}: no test from it ran in the recorded e2e runs, so its writes are unchecked`);
      continue;
    }
    const declared = Array.isArray(entry?.writes) ? entry.writes : [];
    const seen = new Set();
    for (const write of entries.filter((line) => line.kind === 'write' && line.spec === spec)) {
      const sent = write.keys ?? [];
      const sameEndpoint = declared.map((candidate, index) => ({ candidate, index }))
        .filter(({ candidate }) => candidate.method === write.method && pathMatches(candidate.path, write.pathname));
      if (sameEndpoint.length === 0) {
        errors.push(`UNDECLARED ${spec}: its test "${write.test}" had ${write.method} ${write.pathname} accepted, which its entry does not declare`);
        continue;
      }
      // Seen only with its exact key set: a write that sent fewer keys than declared
      // must not let the declaration's covers stand in for a shape it never sent.
      const exact = sameEndpoint.find(({ candidate }) => sameKeys(sent, Object.keys(candidate.keys)));
      if (exact) {
        seen.add(exact.index);
        continue;
      }
      const nearest = sameEndpoint[0].candidate;
      for (const key of sent.filter((name) => !Object.hasOwn(nearest.keys, name))) {
        errors.push(`UNDECLARED ${spec}: ${write.method} ${write.pathname} sent key "${key}", which ${describe(nearest)} does not declare`);
      }
      const missing = Object.keys(nearest.keys).filter((name) => !sent.includes(name));
      if (missing.length > 0) {
        errors.push(`MISSING KEYS ${spec}: its test "${write.test}" had ${write.method} ${write.pathname} accepted without ` +
          `[${missing.sort().join(', ')}], which ${describe(nearest)} declares; declare that key set as its own write`);
      }
    }
    declared.forEach((write, index) => {
      if (!seen.has(index)) errors.push(`STALE    ${spec}: declares ${describe(write)}, but no accepted write matched it`);
      errors.push(...coverShapeErrors(entries, spec, write, specs));
    });
  }
  return [...new Set(errors)];
}
