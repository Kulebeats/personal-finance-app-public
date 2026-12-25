/**
 * OPS-011: a loopback address and port show where a server listens, not which one it is.
 * A hosted job names the cluster it started (scripts/ci/start-postgres.sh), and the first
 * administrative connection must reach that same cluster before anything is created.
 */
export function expectedTestCluster(env) {
  const expected = env.TEST_DATABASE_CLUSTER_ID;
  if (!expected && env.GITHUB_ACTIONS !== 'true') return null;
  if (!/^\d+$/.test(expected ?? '')) {
    throw new Error('REFUSING TEST TARGET: TEST_DATABASE_CLUSTER_ID must name the PostgreSQL this job started');
  }
  return expected;
}

export async function assertTestCluster(client, expected) {
  if (expected === null) return;
  const { rows } = await client.query('SELECT system_identifier::text AS cluster FROM pg_control_system()');
  if (rows[0]?.cluster !== expected) {
    throw new Error('REFUSING TEST TARGET: the maintenance endpoint is another PostgreSQL, not the one this job started');
  }
}
