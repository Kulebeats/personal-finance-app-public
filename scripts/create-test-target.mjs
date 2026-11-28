#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { parseConnection, validateManifest } from '../server/testing/test-target.mjs';

// This helper writes credentials-free intent only. It never connects or loads .env.
const output = process.argv[2];
if (!output) throw new Error('Usage: node scripts/create-test-target.mjs <manifest.json>');
const connection = parseConnection(process.env.TEST_DATABASE_URL);
// Production-runtime profile only: a disposable loopback Redis, named by address (no credentials).
function redisEndpoint(value) {
  if (!value) return undefined;
  const url = new URL(value);
  if (url.protocol !== 'redis:' || url.username || url.password || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    throw new Error('TEST_REDIS_URL must be redis://<loopback host>:<port> with no credentials, database or options');
  }
  return { host: url.hostname, port: Number(url.port) };
}
const target = validateManifest({
  version: 1, disposable: true, synthetic: true,
  host: connection.host, port: connection.port, database: connection.database,
  runId: process.env.TEST_RUN_ID,
  server: process.env.TEST_SERVER_ORIGIN ? { origin: process.env.TEST_SERVER_ORIGIN } : undefined,
  ...(process.env.TEST_REDIS_URL ? { redis: redisEndpoint(process.env.TEST_REDIS_URL) } : {}),
}, process.env.TEST_RUN_ID);
writeFileSync(output, JSON.stringify(target, null, 2) + '\n', { flag: 'wx' });
console.log('Wrote explicit synthetic test target manifest (no connection attempted).');
