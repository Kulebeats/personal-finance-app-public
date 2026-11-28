import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { validateManifest } from "../test-target.mjs";
import { freeLoopbackPort } from "../tls-front";
import { envSchema } from "../../utils/validateEnv";

/**
 * The production runtime widens the test guards by exactly three things, each
 * only for a manifest that declares them: an https browser origin, one
 * loopback Redis endpoint, and verified TLS to the manifest database. Each
 * guard runs in its own process (they patch globals once and for all).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RUN_ID = "run20261129";
// Port 9 (discard): nothing listens, so an allowed connection fails with a refusal, never a database.
const DATABASE_PORT = 9;
const base = {
  version: 1, disposable: true, synthetic: true, host: "127.0.0.1", port: DATABASE_PORT,
  database: `pfa_ci_runtime_${RUN_ID}_test`, runId: RUN_ID,
};
const tlsTarget = { ...base, server: { origin: "https://127.0.0.1:5443" }, redis: { host: "127.0.0.1", port: 56379 } };
const httpTarget = { ...base, server: { origin: "http://127.0.0.1:5127" } };

/** Runs a module script in a fresh Node process from the repository root; fails the test on a non-zero exit. */
function runIsolated(script: string): void {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { cwd: ROOT, encoding: "utf8", timeout: 20_000 });
  expect(result.status, result.stderr).toBe(0);
}

describe("production runtime manifest", () => {
  it("accepts an https loopback origin and a loopback Redis endpoint", () => {
    expect(validateManifest(tlsTarget, RUN_ID)).toMatchObject({ server: tlsTarget.server, redis: tlsTarget.redis });
  });

  it.each([
    ["a remote Redis", { ...tlsTarget, redis: { host: "cache.example.invalid", port: 6379 } }, /redis must be an explicit loopback/],
    ["a Redis without a port", { ...tlsTarget, redis: { host: "127.0.0.1" } }, /redis must be an explicit loopback/],
    ["Redis on the database port", { ...tlsTarget, redis: { host: "127.0.0.1", port: DATABASE_PORT } }, /ports must differ/],
    ["Redis on the server port", { ...tlsTarget, redis: { host: "127.0.0.1", port: 5443 } }, /ports must differ/],
    ["a remote https origin", { ...tlsTarget, server: { origin: "https://app.example.invalid:5443" } }, /loopback http\(s\) origin/],
  ])("refuses %s", (_case, target, message) => {
    expect(() => validateManifest(target, RUN_ID)).toThrow(message);
  });
});

describe("the app port behind the TLS front", () => {
  const portRule = envSchema.innerType().shape.PORT;

  it("is a free loopback port the app's own PORT validation accepts (listen(0)'s \"0\" is refused)", async () => {
    const port = await freeLoopbackPort("127.0.0.1");
    expect(portRule.safeParse(String(port))).toMatchObject({ success: true, data: port });
    expect(portRule.safeParse("0").success).toBe(false);
  });
});

describe("production runtime network guard", () => {
  const guard = new URL("../network-guard.mjs", import.meta.url).href;

  it("allows the manifest Redis and TLS to the https origin, with TLS still bound to allowed endpoints", () => {
    runIsolated(`
      import assert from "node:assert/strict";
      import net from "node:net";
      import tls from "node:tls";
      const dispatched = [];
      net.Socket.prototype.connect = function (...args) { dispatched.push(args[0]); return this; };
      const { installNetworkGuard } = await import(${JSON.stringify(guard)});
      const target = ${JSON.stringify(tlsTarget)};
      installNetworkGuard({ target, browserOrigin: target.server.origin });
      net.connect({ host: "127.0.0.1", port: 56379 });
      tls.connect({ host: "127.0.0.1", port: 5443, rejectUnauthorized: false });
      assert.equal(dispatched.length, 2);
      assert.throws(() => net.connect({ host: "127.0.0.1", port: 6379 }), /TEST NETWORK DENIED/);
      assert.throws(() => tls.connect({ host: "127.0.0.1", port: 465 }), /TEST NETWORK DENIED/);
      assert.throws(() => tls.connect({ host: "smtp.example.invalid", port: 465 }), /TEST NETWORK DENIED/);
      assert.equal(dispatched.length, 2);
    `);
  });

  it("keeps TLS dispatch disabled for an http manifest", () => {
    runIsolated(`
      import assert from "node:assert/strict";
      import tls from "node:tls";
      const { installNetworkGuard } = await import(${JSON.stringify(guard)});
      const target = ${JSON.stringify(httpTarget)};
      installNetworkGuard({ target, browserOrigin: target.server.origin });
      assert.throws(() => tls.connect({ host: "127.0.0.1", port: 5127 }), /TLS\\/provider\\/mail\\/push dispatch is disabled/);
    `);
  });
});

describe("production runtime Postgres guard", () => {
  const guard = new URL("../postgres-guard.mjs", import.meta.url).href;
  /** Connects to the manifest endpoint (nothing listens there) and returns the error message. */
  const attempt = (target: object, ssl: unknown) => `
    import assert from "node:assert/strict";
    import pg from "pg";
    const { installPostgresGuard } = await import(${JSON.stringify(guard)});
    const target = ${JSON.stringify(target)};
    await installPostgresGuard({ mode: "database", target });
    const client = new pg.Client({ host: "127.0.0.1", port: target.port, database: target.database,
      user: "synthetic", password: "synthetic", ssl: ${JSON.stringify(ssl)}, connectionTimeoutMillis: 2000 });
    const message = await client.connect().then(() => "connected", (error) => error.message);
  `;

  it("lets verified TLS reach the manifest database only for an https manifest", () => {
    runIsolated(`${attempt(tlsTarget, { rejectUnauthorized: true })}
      assert.doesNotMatch(message, /TEST DATABASE DENIED/);`);
  });

  it.each([
    ["unverified TLS", tlsTarget, { rejectUnauthorized: false }],
    ["TLS for an http manifest", httpTarget, { rejectUnauthorized: true }],
  ])("refuses %s", (_case, target, ssl) => {
    runIsolated(`${attempt(target, ssl)}
      assert.match(message, /TEST DATABASE DENIED/);`);
  });
});
