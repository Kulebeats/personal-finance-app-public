/**
 * OPS-003: the Render blueprint (render.yaml), parsed rather than matched by
 * substring (scripts/verify-deploy-readiness.mjs), agrees with the code it
 * deploys. The blueprint's single web service runs every catalogued job
 * in-process (no Render cron or worker service): booted through the production
 * bootstrap (runApp) with the blueprint's environment, it schedules each one.
 * CRON_SECRET is generated, and its deploy health check is the app's
 * database-gated readiness probe.
 */
import { readFileSync } from "node:fs";
import type { Server } from "node:http";
import { posix } from "node:path";
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { describe, expect, it, vi } from "vitest";

// The scheduler under the bootstrap is real; only node-cron is captured, and
// the work it would start (outbox, journal writes, boot checks) is stubbed.
const scheduledTaskNames = vi.hoisted(() => [] as string[]);
vi.mock("node-cron", () => ({ default: {
  validate: () => true,
  schedule: (_expression: string, _task: () => void, options: { name: string }) => {
    scheduledTaskNames.push(options.name);
    return { stop: async () => undefined };
  },
} }));
vi.mock("../../events/processor", async (original) => ({
  ...await original<typeof import("../../events/processor")>(), startProcessor: vi.fn(), stopProcessor: vi.fn(),
}));
vi.mock("../jobJournal", async (original) => ({
  ...await original<typeof import("../jobJournal")>(), recordSchedulerStart: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("../../../utils/processHandlers", () => ({ registerProcessErrorHandlers: vi.fn() }));
vi.mock("../../../modules/settings/settings.privacy-export.storage", async (original) => ({
  ...await original<typeof import("../../../modules/settings/settings.privacy-export.storage")>(),
  checkPersonalExportStorageAtBoot: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../storage/runtime", async (original) => ({
  ...await original<typeof import("../../storage/runtime")>(), checkObjectStoreAtBoot: vi.fn().mockResolvedValue(true),
}));
vi.mock("../../../modules/settings/settings.account-deletion.purge", async (original) => ({
  ...await original<typeof import("../../../modules/settings/settings.account-deletion.purge")>(),
  drainStoragePurgeItemsAtBoot: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("../../../config/session-store", async () => {
  const { default: library } = await import("express-session");
  return { sessionStore: new library.MemoryStore() };
});
vi.mock("../../../db", () => ({ db: {}, pool: { query: vi.fn().mockRejectedValue(new Error("synthetic DB outage")) } }));
vi.mock("../../../config/redis", () => ({ redis: null, productionRedis: null, assertRequiredJobCapabilities: vi.fn() }));
vi.mock("../../../routes", () => ({ registerRoutes: vi.fn() }));
vi.mock("../../../auth", () => ({
  attachUser: (_req: Request, _res: Response, next: NextFunction) => next(),
  requireAuth: (_req: Request, _res: Response, next: NextFunction) => next(),
}));
vi.mock("../../../middleware/householdGuard", () => ({ householdGuard: (_req: Request, _res: Response, next: NextFunction) => next() }));
vi.mock("../../../middleware/uploadsAuth", () => ({ serveUpload: vi.fn() }));

import runApp, { app } from "../../../app";
import { registerRoutes } from "../../../routes";
import { stopScheduler } from "../../../scheduler";
import { startProcessor } from "../../events/processor";
import { parseBlockYaml, type YamlMap, type YamlValue } from "../../../testing/blueprint-yaml";
import { SCHEDULED_JOB_SPECS } from "../jobCatalog";

const RECOVERY_TASK = "scheduler.retry-incomplete";
const SIGNALS = ["SIGTERM", "SIGINT"] as const;

/** Boots the app as production does, under `env`, with no port bound and no signal handlers left behind. */
async function bootWith(env: Readonly<Record<string, string>>): Promise<void> {
  const listen = vi.fn();
  vi.mocked(registerRoutes).mockResolvedValue({ listen, close: vi.fn(), getConnections: vi.fn() } as unknown as Server);
  const before = new Map(SIGNALS.map((signal) => [signal, process.listeners(signal)]));
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  try {
    await runApp(async () => undefined);
    expect(listen).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllEnvs();
    for (const signal of SIGNALS) {
      for (const listener of process.listeners(signal)) if (!before.get(signal)?.includes(listener)) process.off(signal, listener);
    }
  }
}

function asMap(value: YamlValue | undefined, where: string): YamlMap {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error(`${where} is not a mapping`);
  return value as YamlMap;
}

function asList(value: YamlValue | undefined, where: string): readonly YamlValue[] {
  if (!Array.isArray(value)) throw new Error(`${where} is not a list`);
  return value;
}

const blueprint = asMap(parseBlockYaml(readFileSync(new URL("../../../../render.yaml", import.meta.url), "utf8")), "render.yaml");
const services = asList(blueprint.services, "services").map((service, index) => asMap(service, `services[${index}]`));
const webServices = services.filter((service) => service.type === "web");
const web = webServices[0];
const envVars = asList(web?.envVars, "web envVars").map((entry, index) => asMap(entry, `envVars[${index}]`));

/** A quoted or plain string value: Render reads env values as strings, so a plain `true` is a mismatch. */
function text(value: YamlValue | undefined, where: string): string {
  if (typeof value !== "string") throw new Error(`${where} is not a string: ${JSON.stringify(value)}`);
  return value;
}

function envVar(key: string): YamlMap {
  const matches = envVars.filter((entry) => entry.key === key);
  if (matches.length !== 1) throw new Error(`expected one ${key} env var, found ${matches.length}`);
  return matches[0];
}

function absolutePosixPath(value: string, where: string): string {
  expect(posix.isAbsolute(value), `${where} must be an absolute POSIX path`).toBe(true);
  expect(value.split("/"), `${where} contains a parent-directory segment`).not.toContain("..");
  return posix.resolve(value);
}

function isWithin(parent: string, child: string): boolean {
  const relative = posix.relative(parent, child);
  return relative !== ".." && !relative.startsWith("../");
}

it("declares separate durable storage directories on the web disk (OPS-001)", () => {
  const disk = asMap(web.disk, "web disk");
  const mount = absolutePosixPath(text(disk.mountPath, "disk.mountPath"), "disk.mountPath");
  const storageDriver = envVars.some((entry) => entry.key === "STORAGE_DRIVER")
    ? text(envVar("STORAGE_DRIVER").value, "STORAGE_DRIVER")
    : "";
  const keys = ["AUTHORITY_LOG_DIR", "PERSONAL_EXPORT_DIR"];
  if (storageDriver === "s3") {
    expect(envVars.some((entry) => entry.key === "STORAGE_LOCAL_DIR")).toBe(false);
  } else {
    expect(storageDriver.trim() || "local").toBe("local");
    keys.push("STORAGE_LOCAL_DIR");
  }

  const roots = new Map<string, string>();
  for (const key of keys) {
    const value = text(envVar(key).value, key);
    const root = absolutePosixPath(key === "STORAGE_LOCAL_DIR" ? value.trim() : value, key);
    expect(root !== mount && isWithin(mount, root), `${key} must be below disk.mountPath`).toBe(true);
    for (const [otherKey, otherRoot] of roots) {
      expect(isWithin(root, otherRoot) || isWithin(otherRoot, root), `${key} overlaps ${otherKey}`).toBe(false);
    }
    roots.set(key, root);
  }
});

describe("render.yaml declares the deployment the scheduler and readiness code expect (OPS-003)", () => {
  it("has exactly one web service, on one instance", () => {
    expect(webServices).toHaveLength(1);
    expect(web.numInstances).toBe(1);
  });

  it("declares no Render cron or worker service: booted with its environment, the web service schedules every catalogued job", async () => {
    expect(services.map((service) => service.type)).toEqual(["web", "keyvalue"]);
    expect(SCHEDULED_JOB_SPECS.length).toBeGreaterThan(0);
    const env = {
      NODE_ENV: text(envVar("NODE_ENV").value, "NODE_ENV"),
      SCHEDULER_ENABLED: text(envVar("SCHEDULER_ENABLED").value, "SCHEDULER_ENABLED"),
    };
    expect(env).toEqual({ NODE_ENV: "production", SCHEDULER_ENABLED: "true" });

    try {
      await bootWith(env);
      // Each catalogued job once, through the production bootstrap, plus the recovery sweep and the outbox.
      expect(scheduledTaskNames.filter((name) => name !== RECOVERY_TASK)).toEqual(SCHEDULED_JOB_SPECS.map((spec) => spec.name));
      expect(scheduledTaskNames.filter((name) => name === RECOVERY_TASK)).toHaveLength(1);
      expect(startProcessor).toHaveBeenCalledTimes(1);
    } finally {
      await stopScheduler();
    }
  });

  it("generates CRON_SECRET, which production refuses to start without, and leaves the cron door mounted", () => {
    expect(envVar("CRON_SECRET")).toEqual({ key: "CRON_SECRET", generateValue: true });
    expect(envVars.some((entry) => entry.key === "CRON_HTTP_ENABLED")).toBe(false);
  });

  it("checks deploy health on the readiness probe, which fails while the database is down and liveness stays up", async () => {
    const path = web.healthCheckPath;
    expect(path).toBe("/health/ready");

    expect((await request(app).get(String(path))).status).toBe(503);
    expect((await request(app).get("/health/live")).status).toBe(200);
  });
});

describe("the blueprint parser fails closed outside its subset", () => {
  it("keeps quoted and plain scalars distinct", () => {
    expect(parseBlockYaml('a: "true"\nb: true\nc: 1\nd: "1"\ne: https://x.test/a#b # note')).toEqual({
      a: "true", b: true, c: 1, d: "1", e: "https://x.test/a#b",
    });
  });

  it("reads a sequence of mappings and of scalars", () => {
    expect(parseBlockYaml("list:\n  - key: A\n    value: one\n  - plain\n")).toEqual({ list: [{ key: "A", value: "one" }, "plain"] });
  });

  it.each([
    ["a flow sequence", "a: [1, 2]"],
    ["a flow mapping", "a: { b: 1 }"],
    ["an anchor", "a: &anchor 1"],
    ["an alias", "a: *anchor"],
    ["a block scalar", "a: |\n  text"],
    ["a duplicate key", "a: 1\na: 2"],
    ["tab indentation", "a:\n\tb: 1"],
    ["a second document", "a: 1\n---\nb: 2"],
    ["an escape", 'a: "x\\ny"'],
    ["an ambiguous plain value", "a: yes"],
    ["a key with no value", "a:\nb: 1"],
    ["stray indentation", "a: 1\n  b: 2"],
    // S2: an inline key keeps its own column, so the keys below it no longer line up with it.
    ["a mapping misaligned after its item marker", "list:\n  -   type: web\n    name: app"],
  ])("rejects %s", (_name, source) => {
    expect(() => parseBlockYaml(source)).toThrow();
  });
});
