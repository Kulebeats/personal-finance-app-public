#!/usr/bin/env node
import { writeFileSync } from 'node:fs';
import { parseConnection, validateManifest } from '../server/testing/test-target.mjs';

// This helper writes credentials-free intent only. It never connects or loads .env.
const output = process.argv[2];
if (!output) throw new Error('Usage: node scripts/create-test-target.mjs <manifest.json>');
const connection = parseConnection(process.env.TEST_DATABASE_URL);
// The runtime job obtains the process identity from inside its disposable Redis container.
function redisEndpoint(value, runId) {
  if (process.env.PFA_BROWSER_RUNTIME !== 'production') throw new Error('Manifest Redis requires the production browser runtime');
  let url;
  try { url = new URL(value); } catch { throw new Error('TEST_REDIS_URL must be an explicit Redis URL'); }
  if (url.protocol !== 'redis:' || url.username || url.password || !['', '/'].includes(url.pathname) || url.search || url.hash) {
    throw new Error('TEST_REDIS_URL must be redis://<loopback host>:<port> with no credentials, database or options');
  }
  return { host: url.hostname, port: Number(url.port), runId };
}
const target = validateManifest({
  version: 1, disposable: true, synthetic: true,
  host: connection.host, port: connection.port, database: connection.database,
  runId: process.env.TEST_RUN_ID,
  server: process.env.TEST_SERVER_ORIGIN ? { origin: process.env.TEST_SERVER_ORIGIN } : undefined,
  ...((process.env.TEST_REDIS_URL || process.env.TEST_REDIS_RUN_ID)
    ? { redis: redisEndpoint(process.env.TEST_REDIS_URL, process.env.TEST_REDIS_RUN_ID) } : {}),
}, process.env.TEST_RUN_ID);
writeFileSync(output, JSON.stringify(target, null, 2) + '\n', { flag: 'wx' });
console.log('Wrote explicit synthetic test target manifest (no connection attempted).');
