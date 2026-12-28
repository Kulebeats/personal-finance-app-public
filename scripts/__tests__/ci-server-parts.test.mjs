import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

// CI runs the server suite in parallel parts. The required check is `verify`,
// so it must fail when a part fails, is skipped or goes missing.
const workflow = readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const job = (name) => {
  const body = workflow.split(/^(?=  [a-z0-9-]+:$)/m).find((text) => text.startsWith(`  ${name}:\n`));
  assert.ok(body, `job ${name} exists`);
  return body;
};

test('verify always starts and first refuses a server suite that did not pass', () => {
  const verify = job('verify');
  assert.match(verify, /^    needs: server-tests$/m);
  // Without always() a failed part would skip verify, which GitHub counts as passed.
  assert.match(verify, /^    if: always\(\) && \(/m);
  const firstStep = verify.split('    steps:\n')[1].split(/\n\n/)[0];
  assert.match(firstStep, /SERVER_TESTS: \$\{\{ needs\.server-tests\.result \}\}/);
  assert.match(firstStep, /^          test "\$SERVER_TESTS" = success$/m);
  assert.doesNotMatch(verify, /continue-on-error/);
});

test('both jobs run on the same events', () => {
  const condition = job('server-tests').match(/^    if: (.+)$/m)[1];
  assert.ok(job('verify').includes(`    if: always() && (${condition})\n`));
});

test('the parts add up to the whole suite and none can go missing', () => {
  const parts = job('server-tests');
  const list = parts.match(/^        part: \[(.+)\]$/m)[1].split(', ').map(Number);
  assert.deepEqual(list, list.map((_, index) => index + 1));
  assert.match(parts, /--shard=\$\{\{ matrix\.part \}\}\/\$\{\{ strategy\.job-total \}\}/);
  assert.match(parts, /^      parts: \$\{\{ strategy\.job-total \}\}$/m);
  assert.match(parts, /^          if-no-files-found: error$/m);
  assert.doesNotMatch(parts, /continue-on-error/);
  assert.match(job('verify'), /^          test "\$found" -eq "\$PARTS"\n          npm run test:coverage:server:join /m);
});
