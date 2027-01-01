import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Download, Response } from "@playwright/test";
import {
  PERSONAL_EXPORT_ARCHIVE_VERSION, PERSONAL_EXPORT_JSON_ENTRY, PERSONAL_EXPORT_TYPE,
  type PersonalExportItem, type PersonalExportSections,
} from "../shared/personal-data-export";
import { readStoredZip } from "../server/modules/settings/__tests__/personal-export-archive-reader";
import { readPersonalExportFile } from "../server/modules/settings/settings.privacy-export.files";
import { createCompletionFixture, type CompletionFixture } from "../server/testing/fixtures/completion-fixtures";
import { withFixtureClient } from "../server/testing/fixtures/fixture-context";
import { expect, test, type Page } from "./protected-test";
import { signInAs } from "./utils/fixture-session";

const REQUEST = "/api/settings/privacy/export";
const LIST = "/api/settings/privacy/exports";
const STEP_UP = "/api/settings/security/step-up";
type Envelope<T> = { success: boolean; data: T };

function isResponse(response: Response, method: "GET" | "POST", path: string) {
  const { pathname, search } = new URL(response.url());
  return response.request().method() === method && pathname + search === path;
}

function expectSigned(response: Response, fixture: CompletionFixture) {
  const headers = response.request().headers();
  expect(headers["x-capital-subject"]).toBe(fixture.userId);
  expect(headers["x-capital-household"]).toBe(fixture.householdId);
}

async function seedPrivateAccounts(fixture: CompletionFixture) {
  const peerId = randomUUID();
  const own = { id: randomUUID(), owner: fixture.userId, name: "Synthetic export requester private account" };
  const peer = { id: randomUUID(), owner: peerId, name: "Synthetic peer private account " + peerId };
  await withFixtureClient(async client => {
    await client.query("BEGIN");
    try {
      // The peer never signs in and has no usable password hash.
      await client.query(`INSERT INTO users (id, username, email, password_hash, email_verified)
        VALUES ($1, $2, $3, '', true)`, [peerId, "export-peer-" + peerId, "export-peer-" + peerId + "@example.invalid"]);
      await client.query("INSERT INTO household_members (household_id, user_id, role) VALUES ($1, $2, 'member')",
        [fixture.householdId, peerId]);
      await client.query(`INSERT INTO accounts
        (id, household_id, owner_user_id, name, type, currency, initial_balance, balance, is_private)
        VALUES ($1, $3, $4, $6, 'checking', 'ZMW', 100, 100, true),
               ($2, $3, $5, $7, 'checking', 'ZMW', 250, 250, true)`,
      [own.id, peer.id, fixture.householdId, own.owner, peer.owner, own.name, peer.name]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    }
  });
  return { own, peer };
}

interface StoredExport {
  id: string;
  household_id: string | null;
  user_id: string;
  status: string;
  file_format: string;
  file_url: string;
  record_count: number;
  parameters: {
    kind: string; version: number; householdId: string; sha256: string; sizeBytes: number;
    publishedAt: string; sections: PersonalExportSections; sourceAccountIds: string[];
  };
}

async function ownedExport(userId: string) {
  const { rows } = await withFixtureClient(client => client.query<StoredExport>(`SELECT id, user_id, household_id,
    status, file_format, file_url, record_count, parameters
    FROM data_exports WHERE user_id=$1 AND export_type=$2`, [userId, PERSONAL_EXPORT_TYPE]));
  expect(rows).toHaveLength(1);
  return rows[0];
}

async function exportAudits(id: string) {
  const { rows } = await withFixtureClient(client => client.query(`SELECT id, action, user_id, household_id, details
    FROM audit_logs WHERE entity_type='data_export' AND entity_id=$1 ORDER BY created_at, id`, [id]));
  return rows;
}

/** Read a clone of the original browser fetch. Never fetch the archive twice. */
async function observeDownloadResponse(page: Page, downloadPath: string) {
  return page.evaluateHandle((expectedPath) => {
    const nativeFetch = window.fetch;
    let capture: Promise<{ url: string; bytes: number[] } | null> | undefined;
    const restore = () => { window.fetch = nativeFetch; };
    window.fetch = (input, options) => {
      const response = nativeFetch.call(window, input, options);
      const request = input instanceof Request ? input : undefined;
      const target = new URL(request?.url ?? String(input), location.href);
      const method = options?.method ?? request?.method ?? "GET";
      if (method === "GET" && target.origin === location.origin && target.pathname + target.search === expectedPath) {
        restore();
        capture = response.then(async result => ({
          url: result.url, bytes: Array.from(new Uint8Array(await result.clone().arrayBuffer())),
        })).catch(() => null);
      }
      return response;
    };
    return {
      async read() {
        const captured = await capture;
        if (!captured) throw new Error("Could not observe the original signed archive response");
        return captured;
      },
      restore,
    };
  }, downloadPath);
}

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

test("exports only the requester's visible data from Security and refuses the same ready row after expiry", async ({ page }) => {
  const fixture = await createCompletionFixture();
  const { own, peer } = await seedPrivateAccounts(fixture);
  await signInAs(page, fixture);
  const [initial] = await Promise.all([
    page.waitForResponse(response => isResponse(response, "GET", LIST)),
    page.goto("/settings/security"),
  ]);
  expect(initial.status()).toBe(200);
  expectSigned(initial, fixture);
  expect(await initial.json()).toEqual({ success: true, data: [] });
  await expect(page.getByRole("heading", { name: "Your data", exact: true })).toBeVisible();
  await expect(page.getByText("You have not exported your data yet.", { exact: true })).toBeVisible();

  const submittedStatuses: number[] = [];
  const recordSubmit = (response: Response) => {
    if (isResponse(response, "POST", REQUEST)) submittedStatuses.push(response.status());
  };
  page.on("response", recordSubmit);
  try {
    const [challenge] = await Promise.all([
      page.waitForResponse(response => isResponse(response, "POST", REQUEST)),
      page.getByRole("button", { name: "Export my data", exact: true }).click(),
    ]);
    expect(challenge.status()).toBe(401);
    expectSigned(challenge, fixture);
    expect(challenge.request().postDataJSON()).toEqual({});
    expect(await challenge.json()).toMatchObject({
      success: false, requiresStepUp: true, level: "SETTINGS", error: { code: "STEP_UP_REQUIRED" },
    });

    const stepUp = page.getByRole("dialog", { name: "Confirm it's you" });
    await stepUp.getByLabel("Password", { exact: true }).fill(fixture.password);
    // Subscribe before Confirm. The worker can finish before the first post-202 GET.
    const acceptedRequest = page.waitForResponse(response => isResponse(response, "POST", REQUEST));
    const acceptedExport = acceptedRequest.then(async response => ({
      response, queued: await response.json() as Envelope<PersonalExportItem>,
    }));
    const readyList = page.waitForResponse(async response => {
      if (!isResponse(response, "GET", LIST) || response.status() !== 200) return false;
      const { queued } = await acceptedExport;
      const body = await response.json() as Envelope<PersonalExportItem[]>;
      return body.success && body.data.some(item => item.id === queued.data?.id && item.status === "ready");
    });
    // Keep the waiter active if an assertion fails before we await the result.
    void readyList.catch(() => undefined);
    const [verified, { response: accepted, queued }] = await Promise.all([
      page.waitForResponse(response => isResponse(response, "POST", STEP_UP)),
      acceptedExport,
      stepUp.getByRole("button", { name: "Confirm", exact: true }).click(),
    ]);
    expect(verified.status()).toBe(200);
    expectSigned(verified, fixture);
    expect(await verified.json()).toMatchObject({ success: true });
    expect(accepted.status()).toBe(202);
    expectSigned(accepted, fixture);
    expect(accepted.request().postDataJSON()).toEqual({});
    expect(queued).toMatchObject({ success: true, data: { status: "queued", fileFormat: "zip", downloadUrl: null } });
    const { id } = queued.data;
    expect(id).toMatch(/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/);
    const downloadPath = LIST + "/" + id + "/download";

    const ready = await readyList;
    expectSigned(ready, fixture);
    const list = await ready.json() as Envelope<PersonalExportItem[]>;
    expect(list).toMatchObject({ success: true, data: [{ id, status: "ready", fileFormat: "zip", downloadUrl: downloadPath }] });
    const rows = page.getByRole("list", { name: "Your data exports" }).getByRole("listitem");
    await expect(rows).toHaveCount(1);
    await expect(rows.getByText("Ready", { exact: true })).toBeVisible();
    const downloadButton = rows.getByRole("button", { name: /^Download the export requested / });
    await expect(downloadButton).toBeEnabled();

    const stored = await ownedExport(fixture.userId);
    expect(stored).toMatchObject({
      id, user_id: fixture.userId, household_id: null, status: "ready", file_format: "zip", file_url: downloadPath,
      parameters: {
        kind: PERSONAL_EXPORT_TYPE, version: PERSONAL_EXPORT_ARCHIVE_VERSION, householdId: fixture.householdId,
        sourceAccountIds: [own.id], sections: { accounts: 1 }, publishedAt: expect.any(String),
      },
    });
    const manifest = stored.parameters;
    expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(list.data[0]).toMatchObject({
      recordCount: stored.record_count, sections: manifest.sections, sizeBytes: manifest.sizeBytes,
    });

    const observer = await observeDownloadResponse(page, downloadPath);
    let downloaded: Download | undefined;
    try {
      const [served, download] = await Promise.all([
        page.waitForResponse(response => isResponse(response, "GET", downloadPath)),
        page.waitForEvent("download"),
        downloadButton.click(),
      ]);
      downloaded = download;
      expect(served.status()).toBe(200);
      expectSigned(served, fixture);
      const filename = "personal-data-export-" + id + ".zip";
      expect(served.headers()["content-type"]).toMatch(/^application\/zip\b/);
      expect(served.headers()["content-disposition"]).toBe('attachment; filename="' + filename + '"');
        expect(served.headers()["cache-control"]).toBe("no-store");
      expect(download.suggestedFilename()).toBe(filename);
      const bytes = await readFile(await download.path());
      const original = await observer.evaluate(capture => capture.read());
      expect(original.url).toBe(served.url());
      expect(bytes.equals(Buffer.from(original.bytes)), "Playwright's ZIP equals the original signed response").toBe(true);
      expect(bytes.byteLength).toBe(manifest.sizeBytes);
      expect(sha256(bytes)).toBe(manifest.sha256);

      const document = readStoredZip(bytes).get(PERSONAL_EXPORT_JSON_ENTRY);
      if (!document) throw new Error("The real export is missing personal-data.json");
      const json = document.data.toString("utf8");
      expect(JSON.parse(json)).toMatchObject({
        format: "personal-data-export", version: PERSONAL_EXPORT_ARCHIVE_VERSION, householdId: fixture.householdId,
        profile: { id: fixture.userId },
        accounts: [{ id: own.id, name: own.name, isPrivate: true, ownedByYou: true, currency: "ZMW", balance: "100.00" }],
      });
      expect(json).not.toContain(peer.id);
      expect(json).not.toContain(peer.name);
    } finally {
      try { await observer.evaluate(capture => capture.restore()); }
      finally {
        await observer.dispose();
        await downloaded?.delete();
      }
    }

    const audits = await exportAudits(id);
    expect(audits).toHaveLength(3);
    const attribution = { user_id: fixture.userId, household_id: null };
    const source = { exportType: PERSONAL_EXPORT_TYPE, sourceHouseholdId: fixture.householdId };
    expect(audits).toEqual(expect.arrayContaining([
      expect.objectContaining({ ...attribution, action: "CREATE",
        details: { ...source, event: "requested", fileFormat: "zip" } }),
      expect.objectContaining({ ...attribution, action: "UPDATE", details: {
        ...source, event: "completed", fileFormat: "zip", recordCount: stored.record_count,
        sections: manifest.sections, sha256: manifest.sha256, sizeBytes: manifest.sizeBytes,
      } }),
      expect.objectContaining({ ...attribution, action: "PROCESS",
        details: { ...source, event: "download", sha256: manifest.sha256, sizeBytes: manifest.sizeBytes } }),
    ]));

    // Age only this real publication using the DB clock. Neither status nor bytes are replaced.
    const aged = await withFixtureClient(client => client.query(`UPDATE data_exports
      SET parameters=jsonb_set(parameters, '{publishedAt}', to_jsonb(clock_timestamp() - interval '8 days'), false)
      WHERE id=$1 AND user_id=$2 AND household_id IS NULL AND export_type=$3
        AND status='ready' AND file_format='zip' AND file_url=$4 AND parameters->>'sha256' = $5
      RETURNING id, (parameters->>'publishedAt')::timestamptz <= clock_timestamp() - interval '7 days' AS past_retention`,
    [id, fixture.userId, PERSONAL_EXPORT_TYPE, downloadPath, manifest.sha256]));
    expect(aged.rows).toEqual([{ id, past_retention: true }]);
    const oldReady = await ownedExport(fixture.userId);
    expect(oldReady).toEqual({ ...stored, parameters: { ...manifest, publishedAt: expect.any(String) } });
    expect(oldReady.parameters.publishedAt).not.toBe(manifest.publishedAt);
    expect(sha256(await readPersonalExportFile(id, "zip"))).toBe(manifest.sha256);
    await expect(downloadButton).toBeEnabled();

    const expiredDownloads: Download[] = [];
    const recordUnexpected = (download: Download) => { expiredDownloads.push(download); };
    page.on("download", recordUnexpected);
    try {
      let refusalSeen = false;
      const [refused, refreshedRequest] = await Promise.all([
        page.waitForResponse(response => {
          if (!isResponse(response, "GET", downloadPath)) return false;
          refusalSeen = true;
          return true;
        }),
        page.waitForRequest(request => {
          const { pathname, search } = new URL(request.url());
          return refusalSeen && request.method() === "GET" && pathname + search === LIST;
        }),
        downloadButton.click(),
      ]);
      expect(refused.status()).toBe(410);
      expectSigned(refused, fixture);
      expect(refused.headers()["content-type"]).toMatch(/^application\/json\b/);
      expect(refused.headers()["content-disposition"]).toBeUndefined();
      expect(await refused.json()).toMatchObject({ success: false, error: { code: "EXPORT_EXPIRED" } });

      const refreshed = await refreshedRequest.response();
      if (!refreshed) throw new Error("The export list did not refetch after the expired download");
      expect(refreshed.status()).toBe(200);
      expectSigned(refreshed, fixture);
      expect(await refreshed.json()).toMatchObject({ success: true, data: [{ id, status: "expired", downloadUrl: null }] });
      await expect(rows).toHaveCount(1);
      await expect(rows.getByText("Expired", { exact: true }).first()).toBeVisible();
      await expect(downloadButton).toHaveCount(0);
      expect(expiredDownloads).toHaveLength(0);
      expect(await exportAudits(id)).toEqual(audits);
      expect(await ownedExport(fixture.userId)).toEqual(oldReady);
    } finally {
      page.off("download", recordUnexpected);
      await Promise.all(expiredDownloads.map(download => download.delete()));
    }
    expect(submittedStatuses).toEqual([401, 202]);
  } finally {
    page.off("response", recordSubmit);
  }
});

test("opens an older ready personal export from history and downloads the same signed ZIP", async ({ page }) => {
  const fixture = await createCompletionFixture();
  await signInAs(page, fixture);
  const [initial] = await Promise.all([
    page.waitForResponse(response => isResponse(response, "GET", LIST)), page.goto("/settings/security"),
  ]);
  expect(initial.status()).toBe(200);
  expectSigned(initial, fixture);
  expect(await initial.json()).toEqual({ success: true, data: [] });

  let exportRequests = 0;
  page.on("request", request => {
    const { pathname, search } = new URL(request.url());
    if (request.method() === "POST" && pathname + search === REQUEST) exportRequests += 1;
  });
  const submittedStatuses: number[] = [];
  page.on("response", response => {
    if (isResponse(response, "POST", REQUEST)) submittedStatuses.push(response.status());
  });
  const [challenge] = await Promise.all([
    page.waitForResponse(response => isResponse(response, "POST", REQUEST)),
    page.getByRole("button", { name: "Export my data", exact: true }).click(),
  ]);
  expect(challenge.status()).toBe(401);
  expectSigned(challenge, fixture);
  expect(await challenge.json()).toMatchObject({ requiresStepUp: true, level: "SETTINGS", error: { code: "STEP_UP_REQUIRED" } });

  const confirmation = page.getByRole("dialog", { name: "Confirm it's you" });
  await confirmation.getByLabel("Password", { exact: true }).fill(fixture.password);
  const acceptedRequest = page.waitForResponse(response => isResponse(response, "POST", REQUEST) && response.status() === 202)
    .then(async response => ({ response, body: await response.json() as Envelope<PersonalExportItem> }));
  const readyList = page.waitForResponse(async response => {
    if (!isResponse(response, "GET", LIST) || response.status() !== 200) return false;
    const { body } = await acceptedRequest;
    const { data } = await response.json() as Envelope<PersonalExportItem[]>;
    return data.some(item => item.id === body.data.id && item.status === "ready");
  });
  void readyList.catch(() => undefined);
  const [verified, accepted] = await Promise.all([
    page.waitForResponse(response => isResponse(response, "POST", STEP_UP)), acceptedRequest,
    confirmation.getByRole("button", { name: "Confirm", exact: true }).click(),
  ]);
  expect(verified.status()).toBe(200);
  expectSigned(verified, fixture);
  expectSigned(accepted.response, fixture);
  expect(accepted.response.request().postDataJSON()).toEqual({});
  expect(accepted.body).toMatchObject({ success: true, data: { status: "queued", fileFormat: "zip", downloadUrl: null } });
  const id = accepted.body.data.id;
  const downloadPath = `${LIST}/${id}/download`;
  const ready = await readyList;
  expectSigned(ready, fixture);
  const readyBody = await ready.json() as Envelope<PersonalExportItem[]>;
  const stored = await ownedExport(fixture.userId);
  const manifest = stored.parameters;
  expect(stored).toMatchObject({ id, user_id: fixture.userId, status: "ready", file_format: "zip", file_url: downloadPath,
    parameters: { kind: PERSONAL_EXPORT_TYPE, version: PERSONAL_EXPORT_ARCHIVE_VERSION, householdId: fixture.householdId } });
  expect(manifest.sha256).toMatch(/^[0-9a-f]{64}$/);
  expect(readyBody).toMatchObject({ success: true, data: [{
    id, status: "ready", fileFormat: "zip", downloadUrl: downloadPath, recordCount: stored.record_count, sizeBytes: manifest.sizeBytes,
  }] });
  const beforeDownload = await exportAudits(id);
  expect(beforeDownload.map(row => row.action).sort()).toEqual(["CREATE", "UPDATE"]);

  const failedIds = Array.from({ length: 5 }, () => randomUUID());
  // Only the failed entries are fixtures. The older file and its ready row came from the application.
  const inserted = await withFixtureClient(client => client.query<{ id: string }>(`INSERT INTO data_exports
    (id, user_id, export_type, file_format, status, created_at)
    SELECT recent.id, published.user_id, published.export_type, 'zip', 'failed',
      published.created_at + (6 - recent.position) * interval '1 millisecond'
    FROM data_exports published CROSS JOIN unnest($4::uuid[]) WITH ORDINALITY AS recent(id, position)
    WHERE published.id = $1 AND published.user_id = $2 AND published.export_type = $3
      AND published.status = 'ready' AND published.file_format = 'zip' RETURNING id`,
  [id, fixture.userId, PERSONAL_EXPORT_TYPE, failedIds]));
  expect(inserted.rows.map(row => row.id).sort()).toEqual([...failedIds].sort());

  const [reopened] = await Promise.all([
    page.waitForResponse(response => isResponse(response, "GET", LIST)), page.reload(),
  ]);
  expect(reopened.status()).toBe(200);
  expectSigned(reopened, fixture);
  const history = await reopened.json() as Envelope<PersonalExportItem[]>;
  expect(history).toMatchObject({ success: true, data: [
    ...failedIds.map(failedId => ({ id: failedId, status: "failed", downloadUrl: null })),
    { id, status: "ready", fileFormat: "zip", downloadUrl: downloadPath, sizeBytes: manifest.sizeBytes },
  ] });

  const rows = page.getByRole("list", { name: "Your data exports" }).getByRole("listitem");
  const downloadName = /^Download the export requested /;
  await expect(rows).toHaveCount(5);
  await expect(rows.getByText("Failed", { exact: true })).toHaveCount(5);
  await expect(rows.getByRole("button", { name: downloadName })).toHaveCount(0);
  const expand = page.getByRole("button", { name: "Show more exports", exact: true });
  await expand.focus();
  await expect(expand).toBeFocused();
  await expand.press("Enter");
  await expect(rows).toHaveCount(6);
  const older = rows.nth(5);
  await expect(older.getByText("Ready", { exact: true })).toBeVisible();
  const downloadButton = older.getByRole("button", { name: downloadName });
  await expect(downloadButton).toBeEnabled();

  const observer = await observeDownloadResponse(page, downloadPath);
  let downloaded: Download | undefined;
  try {
    const [served, download] = await Promise.all([
      page.waitForResponse(response => isResponse(response, "GET", downloadPath)),
      page.waitForEvent("download"), downloadButton.click(),
    ]);
    downloaded = download;
    const filename = `personal-data-export-${id}.zip`;
    expect(served.status()).toBe(200);
    expectSigned(served, fixture);
    expect(served.headers()["content-type"]).toMatch(/^application\/zip\b/);
    expect(served.headers()["content-disposition"]).toBe(`attachment; filename="${filename}"`);
    expect(served.headers()["cache-control"]).toBe("no-store");
    expect(download.suggestedFilename()).toBe(filename);
    const bytes = await readFile(await download.path());
    const original = await observer.evaluate(capture => capture.read());
    expect(original.url).toBe(served.url());
    expect(bytes.equals(Buffer.from(original.bytes))).toBe(true);
    expect(bytes.byteLength).toBe(manifest.sizeBytes);
    expect(sha256(bytes)).toBe(manifest.sha256);
  } finally {
    try { await observer.evaluate(capture => capture.restore()); }
    finally {
      await observer.dispose();
      await downloaded?.delete();
    }
  }

  const audits = await exportAudits(id);
  expect(audits.filter(row => row.action !== "PROCESS")).toEqual(beforeDownload);
  expect(audits.filter(row => row.action === "PROCESS")).toEqual([expect.objectContaining({
    user_id: fixture.userId, household_id: null, details: {
      event: "download", exportType: PERSONAL_EXPORT_TYPE, sourceHouseholdId: fixture.householdId,
      sha256: manifest.sha256, sizeBytes: manifest.sizeBytes,
    },
  })]);
  expect(submittedStatuses).toEqual([401, 202]);
  expect(exportRequests).toBe(2);
});
