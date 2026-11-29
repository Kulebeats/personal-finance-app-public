/**
 * QA-01 write ledger, read by `scripts/e2e-mutation-check.mjs --writes <dir>`.
 *
 * With PFA_E2E_WRITE_LEDGER set to a directory (CI sets it on the smoke,
 * completion and production-profile runs), each test appends to
 * `<dir>/<pid>.jsonl`:
 * - one `ran` line: the spec file and test it ran from;
 * - one `write` line for every write the server accepted for it (a POST, PUT,
 *   PATCH or DELETE under /api/ answered 2xx, as the protected harness fetched
 *   it), with the top-level keys of its JSON body.
 * - one `step` line for every accepted write a mutation-checked submit step
 *   sent (e2e/utils/submit.ts), naming the step: the gate checks that a
 *   mutant credited with covering an exempt spec's write corrupts a write of
 *   the same method, path and key set, not just another write in its journey.
 * The gate compares an exempt spec's accepted writes with the writes its
 * NOT_MUTATED entry declares, and fails a spec file that ran without being
 * classified. A mutation run (PFA_E2E_MUTATION) records nothing: its writes
 * are corrupted on purpose.
 *
 * Only requests that reach the harness are seen: one a spec fulfils or aborts
 * itself never reaches the server, and APIRequestContext calls (page.request)
 * bypass browser routing.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test as base, type Request, type TestInfo } from "@playwright/test";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

function ledgerDir(): string | null {
  const dir = process.env.PFA_E2E_WRITE_LEDGER;
  if (!dir || process.env.PFA_E2E_MUTATION === "each-step") return null;
  return dir;
}

function append(dir: string, entry: Record<string, unknown>): void {
  mkdirSync(dir, { recursive: true });
  appendFileSync(path.join(dir, `${process.pid}.jsonl`), `${JSON.stringify(entry)}\n`);
}

/** The spec file as the gate lists it: its path from the repository root, with forward slashes. */
function specOf(testInfo: TestInfo): string {
  return path.relative(process.cwd(), testInfo.file).split(path.sep).join("/");
}

function runningTest(): TestInfo | null {
  try {
    return base.info();
  } catch {
    // Outside a test (fixture setup or teardown).
    return null;
  }
}

/** The top-level keys of the request's JSON body; a write with no body has none. */
function bodyKeys(request: Request): string[] {
  if (request.postData() === null) return [];
  let body: unknown;
  try {
    body = request.postDataJSON();
  } catch {
    return ["(not JSON)"];
  }
  if (body === null || body === undefined) return [];
  if (typeof body !== "object" || Array.isArray(body)) return ["(not an object)"];
  return Object.keys(body).sort();
}

export function recordTestRan(testInfo: TestInfo): void {
  const dir = ledgerDir();
  if (!dir) return;
  append(dir, { kind: "ran", spec: specOf(testInfo), title: testInfo.title, test: testInfo.titlePath.slice(1).join(" > "), project: testInfo.project.name });
}

/**
 * A mutation-checked submit step's own write, as a normal run sent it
 * (e2e/utils/submit.ts): the gate matches a mutant credited with covering an
 * exempt spec's write against the write of that mutant's own step.
 */
export function recordStepWrite(step: string, request: Request, status: number): void {
  const dir = ledgerDir();
  const testInfo = runningTest();
  if (!dir || !testInfo || status < 200 || status > 299) return;
  append(dir, {
    kind: "step", spec: specOf(testInfo), title: testInfo.title, step,
    method: request.method(), pathname: new URL(request.url()).pathname, keys: bodyKeys(request),
  });
}

export function recordAcceptedWrite(request: Request, status: number): void {
  const dir = ledgerDir();
  if (!dir || !WRITE_METHODS.has(request.method()) || status < 200 || status > 299) return;
  const pathname = new URL(request.url()).pathname;
  if (!pathname.startsWith("/api/")) return;
  const testInfo = runningTest();
  append(dir, {
    kind: "write", spec: testInfo ? specOf(testInfo) : null, title: testInfo?.title ?? null,
    test: testInfo?.titlePath.slice(1).join(" > ") ?? null,
    method: request.method(), pathname, keys: bodyKeys(request),
  });
}
