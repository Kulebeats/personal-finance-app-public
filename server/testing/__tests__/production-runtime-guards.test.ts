import { spawnSync } from "node:child_process";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { validateManifest } from "../test-target.mjs";
import { freeLoopbackPort, startTlsFront } from "../tls-front";
import { envSchema } from "../../utils/validateEnv";

/**
 * The production runtime widens the test guards by exactly three things, each
 * only for a manifest that declares them: an https browser origin, one
 * loopback Redis endpoint, and verified TLS to the manifest database. Each
 * guard runs in its own process (they patch globals once and for all).
 */
const ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const RUN_ID = "run20261129";
const DATABASE_PORT = 55432;
const REDIS_RUN_ID = "a".repeat(40);
const base = {
  version: 1, disposable: true, synthetic: true, host: "127.0.0.1", port: DATABASE_PORT,
  database: `pfa_ci_runtime_${RUN_ID}_test`, runId: RUN_ID,
};
const redis = { host: "127.0.0.1", port: 56379, runId: REDIS_RUN_ID };
const tlsTarget = { ...base, server: { origin: "https://127.0.0.1:5443" }, redis };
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
    ["a remote Redis", { ...tlsTarget, redis: { ...redis, host: "cache.example.invalid" } }, /redis must be an explicit loopback/],
    ["a Redis without a port", { ...tlsTarget, redis: { ...redis, port: undefined } }, /redis must be an explicit loopback/],
    ["a Redis without an identity", { ...tlsTarget, redis: { ...redis, runId: undefined } }, /Redis run_id/],
    ["a malformed Redis identity", { ...tlsTarget, redis: { ...redis, runId: "not-a-run-id" } }, /Redis run_id/],
    ["Redis on the database port", { ...tlsTarget, redis: { ...redis, port: DATABASE_PORT } }, /ports must differ/],
    ["Redis on the server port", { ...tlsTarget, redis: { ...redis, port: 5443 } }, /ports must differ/],
    ["Redis on an http manifest", { ...httpTarget, redis }, /https.*origin/],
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

  it.each(["127.0.0.1", "::1"])("forwards to the app's bound %s address", async (appHost) => {
    const front = new https.Server();
    const stop = new Error("stub stopped before dispatch");
    try {
      vi.spyOn(https, "createServer").mockImplementation((_options, listener) => {
        if (listener) front.on("request", listener);
        return front;
      });
      vi.spyOn(front, "listen").mockImplementation((...args: unknown[]) => {
        const onListening = args.at(-1);
        if (typeof onListening === "function") onListening();
        return front;
      });
      const request = vi.spyOn(http, "request").mockImplementation(() => { throw stop; });
      const fixtureFile = fileURLToPath(import.meta.url);
      await startTlsFront({ host: "127.0.0.1", port: 5443, appHost, appPort: 5127, tls: { certFile: fixtureFile, keyFile: fixtureFile } });
      const incoming = new http.IncomingMessage(new net.Socket());
      expect(() => front.emit("request", incoming, new http.ServerResponse(incoming))).toThrow(stop);
      expect(request).toHaveBeenCalledWith(expect.objectContaining({ host: appHost, port: 5127 }), expect.any(Function));
    } finally {
      vi.restoreAllMocks();
    }
  });
});

describe("production runtime network guard", () => {
  const guard = new URL("../network-guard.mjs", import.meta.url).href;
  const redisProxyFixture = String.raw`
    import assert from "node:assert/strict";
    import net from "node:net";
    import { Duplex } from "node:stream";
    const target = ${JSON.stringify(tlsTarget)};
    const proxyPort = 56380;
    const infoCommand = "*2\r\n$4\r\nINFO\r\n$6\r\nserver\r\n";
    const appCommand = "*1\r\n$4\r\nPING\r\n";
    const identity = "run_id:" + target.redis.runId + "\r\n";
    const wire = [];
    const dispatched = [];
    const tick = () => new Promise(setImmediate);
    let listener;
    let bound = false;
    net.createServer = (options, onConnection) => {
      assert.deepEqual(options, { pauseOnConnect: true });
      listener = new net.Server();
      Object.defineProperty(listener, "listening", { get: () => bound });
      listener.address = () => bound ? { address: "127.0.0.1", family: "IPv4", port: proxyPort } : null;
      listener.listen = (endpoint, onListening) => {
        assert.deepEqual(endpoint, { host: "127.0.0.1", port: 0 });
        bound = true;
        queueMicrotask(() => { listener.emit("listening"); onListening(); });
        return listener;
      };
      listener.close = () => { bound = false; listener.emit("close"); return listener; };
      listener.on("connection", onConnection);
      return listener;
    };
    net.Socket.prototype.connect = function ({ host, port }, callback) {
      dispatched.push({ host, port });
      if (port === target.redis.port) {
        assert.equal(host, target.redis.host);
        const writes = [];
        wire.push({ socket: this, writes });
        this.write = (command) => { writes.push(String(command)); return true; };
      }
      if (callback) queueMicrotask(callback);
      return this;
    };
    const { installNetworkGuard } = await import(${JSON.stringify(guard)});
    const auth = installNetworkGuard({ target, productionRuntime: true });
    const direct = (port = target.redis.port, host = target.redis.host) => net.connect({ host, port });
    const assertRawDenied = () => {
      assert.throws(() => direct(), /TEST NETWORK DENIED/);
      assert.throws(() => direct(target.redis.port, "127.0.0.2"), /TEST NETWORK DENIED/);
      assert.throws(() => direct(6379), /TEST NETWORK DENIED/);
    };
    function reply(index, info, framing) {
      const frame = Buffer.from("$" + Buffer.byteLength(info) + "\r\n" + info + "\r\n");
      const { socket } = wire[index];
      if (framing === "high-bit header") frame[0] |= 0x80;
      if (framing === "high-bit trailer") frame[frame.length - 2] |= 0x80;
      socket.emit("data", frame.subarray(0, 8));
      socket.emit("data", frame.subarray(8, framing === "truncated" ? frame.length - 1 : undefined));
      if (framing === "truncated") socket.destroy();
    }
    function acceptClient() {
      const responses = [];
      const socket = new Duplex({ read() {}, write(data, _encoding, done) { responses.push(String(data)); done(); } });
      // Model pauseOnConnect and data already queued when the app constructs its Redis client.
      socket.pause();
      socket.push(Buffer.from(appCommand));
      listener.emit("connection", socket);
      return { socket, responses };
    }
  `;

  it("keeps Redis denied in the ordinary profile, and pins TLS to allowed endpoints", () => {
    runIsolated(`
      import assert from "node:assert/strict";
      import net from "node:net";
      import tls from "node:tls";
      const dispatched = [];
      net.Socket.prototype.connect = function (...args) { dispatched.push(args[0]); return this; };
      const { installNetworkGuard } = await import(${JSON.stringify(guard)});
      const target = ${JSON.stringify(tlsTarget)};
      installNetworkGuard({ target, browserOrigin: target.server.origin });
      assert.throws(() => net.connect({ host: "127.0.0.1", port: 56379 }), /TEST NETWORK DENIED/);
      tls.connect({ host: "127.0.0.1", port: 5443, rejectUnauthorized: false });
      assert.equal(dispatched.length, 1);
      assert.throws(() => net.connect({ host: "127.0.0.1", port: 6379 }), /TEST NETWORK DENIED/);
      assert.throws(() => tls.connect({ host: "127.0.0.1", port: 465 }), /TEST NETWORK DENIED/);
      assert.throws(() => tls.connect({ host: "smtp.example.invalid", port: 465 }), /TEST NETWORK DENIED/);
      assert.equal(dispatched.length, 1);
    `);
  });

  it.each([
    ["a different Redis process", `run_id:${"b".repeat(40)}\r\n`, ""],
    ["no process identity", "redis_version:7.0.0\r\n", ""],
    ["two process identities", `run_id:${REDIS_RUN_ID}\r\nrun_id:${REDIS_RUN_ID}\r\n`, ""],
    ["a truncated reply", `run_id:${REDIS_RUN_ID}\r\n`, "truncated"],
    ["a high-bit RESP header", `run_id:${REDIS_RUN_ID}\r\n`, "high-bit header"],
    ["a high-bit RESP trailer", `run_id:${REDIS_RUN_ID}\r\n`, "high-bit trailer"],
  ])("refuses to start the proxy after %s", (_case, info, framing) => {
    runIsolated(`${redisProxyFixture}
      assertRawDenied();
      assert.deepEqual(dispatched, []);
      const rejected = assert.rejects(auth.startProductionRedisProxy(), /Redis identity/);
      await tick();
      assertRawDenied();
      assert.deepEqual(dispatched, [{ host: target.redis.host, port: target.redis.port }]);
      assert.deepEqual(wire[0].writes, [infoCommand]);
      reply(0, ${JSON.stringify(info)}, ${JSON.stringify(framing)});
      await rejected;
      assert.equal(wire[0].socket.destroyed, true);
      assert.equal(wire[0].socket.listenerCount("data"), 0);
      assert.equal(listener, undefined);
      assertRawDenied();
    `);
  });

  it("proves the same socket for every client, including duplicates and reconnects", () => {
    runIsolated(String.raw`${redisProxyFixture}
      const started = auth.startProductionRedisProxy();
      assert.equal(auth.startProductionRedisProxy(), started);
      await tick();
      assert.deepEqual(wire[0].writes, [infoCommand]);
      reply(0, identity);
      const proxy = await started;
      assert.equal(wire[0].socket.destroyed, true);
      assert.equal(proxy.url, "redis://127.0.0.1:" + proxyPort);
      assertRawDenied();
      direct(proxyPort);

      const first = acceptClient();
      const duplicate = acceptClient();
      await tick();
      assert.deepEqual(wire.map((socket) => socket.writes), [[infoCommand], [infoCommand], [infoCommand]]);
      reply(1, identity);
      reply(2, identity);
      await tick();
      assert.deepEqual(wire[1].writes, [infoCommand, appCommand]);
      assert.deepEqual(wire[2].writes, [infoCommand, appCommand]);
      wire[1].socket.emit("data", Buffer.from("+PONG\r\n"));
      assert.deepEqual(first.responses, ["+PONG\r\n"]);
      assert.deepEqual(duplicate.responses, []);

      wire[1].socket.destroy();
      await tick();
      assert.equal(first.socket.destroyed, true);
      const replacement = acceptClient();
      await tick();
      assert.deepEqual(wire[3].writes, [infoCommand]);
      reply(3, "run_id:" + "b".repeat(40) + "\r\n");
      await tick();
      assert.deepEqual(wire[3].writes, [infoCommand]);
      assert.equal(wire[3].socket.destroyed, true);
      assert.equal(replacement.socket.destroyed, true);
      assert.equal(duplicate.socket.destroyed, false);

      const reconnect = acceptClient();
      await tick();
      assert.deepEqual(wire[4].writes, [infoCommand]);
      reply(4, identity);
      await tick();
      assert.deepEqual(wire[4].writes, [infoCommand, appCommand]);

      const pending = acceptClient();
      await tick();
      proxy.close();
      proxy.close();
      await tick();
      assert.deepEqual(wire[5].writes, [infoCommand]);
      assert.ok(wire.every(({ socket }) => socket.destroyed));
      assert.ok([duplicate, reconnect, pending].every(({ socket }) => socket.destroyed));
      assert.equal(bound, false);
      assert.throws(() => direct(proxyPort), /TEST NETWORK DENIED/);
      assertRawDenied();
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
  /** The real guard sees pg's connection parameters and calls only the in-process transport stub. */
  const attempt = (target: object, ssl: unknown) => `
    import assert from "node:assert/strict";
    import pg from "pg";
    const { markerFor } = await import(${JSON.stringify(new URL("../test-target.mjs", import.meta.url).href)});
    const target = ${JSON.stringify(target)};
    const dispatched = [];
    const queries = [];
    pg.Client.prototype.connect = function (callback) {
      const { host, port, database, ssl } = this.connectionParameters;
      dispatched.push({ host, port, database, ssl });
      callback(null);
    };
    pg.Client.prototype.query = function (sql) {
      queries.push(sql);
      return { rows: [{ host: target.host, port: target.port, database: target.database, marker: markerFor(target) }] };
    };
    const { installPostgresGuard } = await import(${JSON.stringify(guard)});
    await installPostgresGuard({ mode: "database", target });
    const client = new pg.Client({ host: "127.0.0.1", port: target.port, database: target.database,
      user: "synthetic", password: "synthetic", ssl: ${JSON.stringify(ssl)}, connectionTimeoutMillis: 2000 });
    const message = await client.connect().then(() => "connected", (error) => error.message);
  `;

  it("lets verified TLS reach the manifest database only for an https manifest", () => {
    runIsolated(`${attempt(tlsTarget, { rejectUnauthorized: true })}
      assert.equal(message, "connected");
      assert.deepEqual(dispatched, [{ host: target.host, port: target.port, database: target.database, ssl: { rejectUnauthorized: true } }]);
      assert.equal(queries.length, 1);
      assert.ok(queries[0].includes("shobj_description(oid, 'pg_database')"));`);
  });

  it.each([
    ["unverified TLS", tlsTarget, { rejectUnauthorized: false }],
    ["TLS for an http manifest", httpTarget, { rejectUnauthorized: true }],
  ])("refuses %s", (_case, target, ssl) => {
    runIsolated(`${attempt(target, ssl)}
      assert.match(message, /TEST DATABASE DENIED/);
      assert.deepEqual(dispatched, []);
      assert.deepEqual(queries, []);`);
  });
});
