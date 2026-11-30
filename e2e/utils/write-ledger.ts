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
 * itself never reaches the server. APIRequestContext calls (page.request)
 * bypass browser routing, so an exempt spec sends its writes through
 * `ledgerRequest`, which records them as `write` lines with `via: "request"`;
 * the gate fails an exempt spec that calls request.post/put/patch/delete/fetch
 * directly.
 */
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { test as base, type APIRequestContext, type APIResponse, type Request, type TestInfo } from "@playwright/test";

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

/**
 * The spec file as the gate lists it: its path from the repository root, with forward slashes.
 * `testInfo.file` is where `test()` was called, which for a mutation journey is
 * e2e/utils/mutants.ts; the file suite (`titlePath[0]`, relative to rootDir) is the
 * spec Playwright loaded.
 */
function specOf(testInfo: TestInfo): string {
  const specFile = path.resolve(testInfo.config.rootDir, testInfo.titlePath[0] ?? testInfo.file);
  return path.relative(process.cwd(), specFile).split(path.sep).join("/");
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
  return keysOf(body);
}

function keysOf(body: unknown): string[] {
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
    kind: "step", spec: specOf(testInfo), title: testInfo.title, project: testInfo.project.name, step,
    method: request.method(), pathname: new URL(request.url()).pathname, keys: bodyKeys(request),
  });
}

/**
 * The test a write belongs to, read when the request is sent: its response can
 * arrive after that test has ended (or while the next one runs), so reading the
 * running test then would drop the write or credit it to the wrong spec. A write
 * sent while no test runs is recorded with no owner, and the gate fails it.
 */
export function writeOwner(): TestInfo | null {
  return runningTest();
}

function appendWrite(owner: TestInfo | null, method: string, url: string, keys: string[], status: number, via: "browser" | "request"): void {
  const dir = ledgerDir();
  if (!dir || !WRITE_METHODS.has(method) || status < 200 || status > 299) return;
  const pathname = new URL(url).pathname;
  if (!pathname.startsWith("/api/")) return;
  append(dir, {
    kind: "write", spec: owner ? specOf(owner) : null, title: owner?.title ?? null,
    test: owner?.titlePath.slice(1).join(" > ") ?? null, project: owner?.project.name ?? null,
    method, pathname, keys, via,
  });
}

/** A browser write the harness fetched; `owner` is writeOwner() as of when the request was routed. */
export function recordAcceptedWrite(owner: TestInfo | null, request: Request, status: number): void {
  appendWrite(owner, request.method(), request.url(), bodyKeys(request), status, "browser");
}

type LedgerWriteOptions = { data?: unknown; headers?: Record<string, string> };
type LedgerWrite = (url: string, options?: LedgerWriteOptions) => Promise<APIResponse>;

/**
 * An APIRequestContext whose writes go in the ledger like browser writes: the
 * method, the path, the top-level keys of `data`, and the answer's status.
 */
export function ledgerRequest(request: APIRequestContext): { post: LedgerWrite; put: LedgerWrite; patch: LedgerWrite; delete: LedgerWrite } {
  const send = (method: string): LedgerWrite => async (url, options = {}) => {
    const owner = writeOwner();
    const response = await request.fetch(url, { ...options, method });
    appendWrite(owner, method, response.url(), keysOf(options.data), response.status(), "request");
    return response;
  };
  return { post: send("POST"), put: send("PUT"), patch: send("PATCH"), delete: send("DELETE") };
}
