import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { assertTestCluster, expectedTestCluster } from '../../server/testing/test-cluster.mjs';

const script = fileURLToPath(new URL('../ci/start-postgres.sh', import.meta.url));
const OWN = '7588000000000000001', OTHER = '7588000000000000002';

// Stand-ins for the runner's commands: nothing real is started or changed.
const commands = {
  sudo: 'exec "$@"',
  sleep: 'exit 0',
  sysctl: 'if [ "$1" = "-n" ]; then echo "$RESERVED"; else echo "sysctl $*" >> "$CALLS"; fi',
  ss: 'if [ -n "$HOLDER" ]; then echo "$HOLDER"; fi',
  docker: `case "$1" in
    run) echo "docker $*" >> "$CALLS"; echo synthetic-container ;;
    inspect) echo "$RUNNING" ;;
    logs) echo synthetic-log ;;
    exec) case "$*" in *"-h 127.0.0.1"*) echo "$TCP_ID" ;; *) echo "$SOCKET_ID" ;; esac ;;
  esac`,
};

function start(state = {}, args = []) {
  const dir = mkdtempSync(path.join(tmpdir(), 'pfa-ci-postgres-'));
  try {
    for (const [name, body] of Object.entries(commands)) {
      writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
      chmodSync(path.join(dir, name), 0o755);
    }
    const [CALLS, GITHUB_ENV] = ['calls', 'github-env'].map((name) => path.join(dir, name));
    for (const file of [CALLS, GITHUB_ENV]) writeFileSync(file, '');
    const { status, stderr } = spawnSync('bash', [script, ...args], {
      encoding: 'utf8',
      env: { PATH: `${dir}${path.delimiter}${process.env.PATH}`, CALLS, GITHUB_ENV,
        RESERVED: '', HOLDER: '', RUNNING: 'true', SOCKET_ID: OWN, TCP_ID: OWN, ...state },
    });
    return { status, stderr, calls: readFileSync(CALLS, 'utf8'), exported: readFileSync(GITHUB_ENV, 'utf8') };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('reserves the port, starts the job\'s own database and hands on its identity', () => {
  const { status, stderr, calls, exported } = start({ RESERVED: '9000' }, ['-v', '/tls:/tls:ro', '--', '-c', 'ssl=on']);
  assert.equal(status, 0, stderr);
  assert.match(calls, /^sysctl -qw net\.ipv4\.ip_local_reserved_ports=9000,55432\ndocker run /);
  assert.match(calls, /--network host -v \/tls:\/tls:ro .*PGPORT=55432 postgres:18 -c listen_addresses=127\.0\.0\.1 -c ssl=on\n$/);
  assert.equal(exported, `TEST_DATABASE_CLUSTER_ID=${OWN}\n`);
});

test('starts nothing while another program holds the port', () => {
  const result = start({ HOLDER: 'ESTAB 0 0 127.0.0.1:55432 127.0.0.1:443' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /held by another program/);
  assert.doesNotMatch(result.calls, /docker run/);
  assert.equal(result.exported, '');
});

for (const [name, state, message] of [
  ['another PostgreSQL answers', { TCP_ID: OTHER }, /Another PostgreSQL answers/],
  ['the container stopped', { RUNNING: 'false' }, /stopped before it was ready/],
  ['the database never answers on loopback', { TCP_ID: '' }, /did not answer/],
  ['the identity cannot be read', { SOCKET_ID: '' }, /did not answer/],
]) {
  test(`refuses, with no identity handed on, when ${name}`, () => {
    const result = start(state);
    assert.equal(result.status, 1);
    assert.match(result.stderr, message);
    assert.equal(result.exported, '');
  });
}

test('a hosted run must name its cluster; a local run may leave it out', () => {
  assert.throws(() => expectedTestCluster({ GITHUB_ACTIONS: 'true' }), /REFUSING TEST TARGET: .*TEST_DATABASE_CLUSTER_ID/);
  assert.throws(() => expectedTestCluster({ TEST_DATABASE_CLUSTER_ID: 'postgres' }), /REFUSING TEST TARGET/);
  assert.equal(expectedTestCluster({}), null);
  assert.equal(expectedTestCluster({ GITHUB_ACTIONS: 'true', TEST_DATABASE_CLUSTER_ID: OWN }), OWN);
});

test('the bootstrap connection must reach that cluster', async () => {
  const client = (rows) => ({ query: async () => ({ rows }) });
  await assertTestCluster(client([{ cluster: OWN }]), OWN);
  await assert.rejects(assertTestCluster(client([{ cluster: OTHER }]), OWN), /REFUSING TEST TARGET: .*another PostgreSQL/);
  await assert.rejects(assertTestCluster(client([]), OWN), /REFUSING TEST TARGET/);
  await assertTestCluster({ query: () => assert.fail('an unnamed local cluster is not queried') }, null);
});
