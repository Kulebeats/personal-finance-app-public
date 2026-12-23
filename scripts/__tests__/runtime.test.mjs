import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkRuntime } from "../check-runtime.mjs";

test("local, locked, CI and deployment runtime declarations agree", () => {
  assert.equal(checkRuntime(), "24.22.0");
});

test("unsupported and mismatched runtimes fail before app/DB import", () => {
  for (const version of ["20.19.0", "22.23.2", "24.21.0", "26.12.0"]) {
    assert.throws(() => checkRuntime(version), /Node 24.22.0 is required/);
  }
});

const blueprint = readFileSync(new URL("../../render.yaml", import.meta.url), "utf8");
const verifier = new URL("../verify-deploy-readiness.mjs", import.meta.url);

function verifyDeployFixture(t, { scriptOverrides, render = blueprint } = {}) {
  const cwd = mkdtempSync(join(tmpdir(), "pfa-deploy-verify-"));
  const manifestPath = join(cwd, "package.json");
  const blueprintPath = join(cwd, "render.yaml");
  t.after(() => {
    rmSync(manifestPath, { force: true });
    rmSync(blueprintPath, { force: true });
    rmdirSync(cwd);
  });

  const { scripts } = JSON.parse(readFileSync(new URL("../../package.json", import.meta.url), "utf8"));
  writeFileSync(manifestPath, JSON.stringify({ scripts: { ...scripts, ...scriptOverrides } }));
  writeFileSync(blueprintPath, render);

  const result = spawnSync(process.execPath, [fileURLToPath(verifier)], { cwd, encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  return result;
}

test("deploy readiness uses only the package scripts and Render blueprint", (t) => {
  const result = verifyDeployFixture(t);

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Deploy readiness verification passed/);
});

test("deploy readiness still refuses broken backend, migration, and Render declarations", (t) => {
  const result = verifyDeployFixture(t, {
    scriptOverrides: { build: "vite build", start: "vite preview", "db:migrate": "drizzle-kit push" },
    render: blueprint
      .replace("preDeployCommand: npm run db:migrate", "preDeployCommand: npm run db:push")
      .replace("healthCheckPath: /health/ready", "healthCheckPath: /health/live")
      .replace("- key: REDIS_URL", "- key: DISABLED_REDIS_URL"),
  });

  assert.equal(result.status, 1);
  for (const message of [
    "package.json must build the Vite client, the Express production bundle and the R19 restore replay command",
    "package.json start must run the bundled Express backend",
    "package.json must expose db:migrate for versioned production migrations",
    "render.yaml must run db:migrate before traffic shifts",
    "render.yaml must use the readiness endpoint /health/ready as the deploy health check",
    "render.yaml must inject REDIS_URL from the Render Key Value service",
  ]) {
    assert.ok(result.stderr.includes(message), result.stderr);
  }
});
