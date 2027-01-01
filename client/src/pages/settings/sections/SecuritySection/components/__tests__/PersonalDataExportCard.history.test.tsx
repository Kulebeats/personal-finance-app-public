/** @vitest-environment jsdom */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import type { PersonalExportItem } from "@shared/personal-data-export";
import { PERSONAL_EXPORTS_QUERY_KEY } from "@/hooks/usePersonalDataExport";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { PersonalDataExportCard } from "../PersonalDataExportCard";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const LIST = "/api/settings/privacy/exports";
const OWNER = { subject: "53659cce-648b-4e44-877c-801d427321a1", household: "53659cce-648b-4e44-877c-801d427321a2" };
const downloadName = /^Download the export/;
const emptyMessage = "You have not exported your data yet.";

function ready(day: number, fileFormat: "json" | "zip") {
  const id = `53659cce-648b-4e44-877c-${String(day).padStart(12, "0")}`;
  return {
    id, status: "ready", fileFormat,
    createdAt: new Date(Date.UTC(2026, 10, day, 8)).toISOString(),
    expiresAt: new Date(Date.UTC(2026, 10, day + 7, 8)).toISOString(),
    recordCount: 100 + day, sizeBytes: 128, sections: null, downloadUrl: `${LIST}/${id}/download`,
  } satisfies PersonalExportItem;
}

function unavailable(item: PersonalExportItem, status: Exclude<PersonalExportItem["status"], "ready">): PersonalExportItem {
  return { ...item, status, downloadUrl: null };
}

const newest = ready(21, "zip");
const oldJson = ready(16, "json");
const oldZip = ready(15, "zip");
// toItem keeps the original file format and nullable metadata on historical failures.
const historicalFailure: PersonalExportItem = {
  ...unavailable(ready(19, "zip"), "failed"), fileFormat: "csv", recordCount: null, sizeBytes: null,
  createdAt: null, expiresAt: null,
};
const history = [
  newest, unavailable(ready(20, "zip"), "expired"), historicalFailure, unavailable(ready(18, "zip"), "revoked"),
  unavailable(ready(17, "zip"), "expired"), oldJson, oldZip,
];

const listResponse = (data: PersonalExportItem[]) => Response.json({ success: true, data });
const formatTypes = { json: "application/json; charset=utf-8", zip: "application/zip" };
const fileName = (item: ReturnType<typeof ready>) => `personal-data-export-${item.id}.${item.fileFormat}`;
const jsonContents = JSON.stringify({ fixture: "legacy JSON history" });
// End-of-central-directory record for a synthetic empty ZIP. The browser forwards its bytes as an opaque file.
const zipContents = Uint8Array.of(0x50, 0x4b, 0x05, 0x06, ...Array<number>(18).fill(0));
function fileResponse(item: ReturnType<typeof ready>) {
  const format = item.fileFormat;
  return new Response(format === "json" ? jsonContents : zipContents, { headers: {
    "Content-Type": formatTypes[format], "Content-Disposition": `attachment; filename="${fileName(item)}"`,
    "Cache-Control": "no-store",
  } });
}

async function blobBytes(blob: Blob): Promise<Uint8Array> {
  if (typeof blob.arrayBuffer === "function") return new Uint8Array(await blob.arrayBuffer());
  const buffer = await new Promise<ArrayBuffer>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (reader.result === null || typeof reader.result === "string") {
        reject(new TypeError("Expected export bytes from FileReader"));
        return;
      }
      resolve(reader.result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("Could not read the export Blob"));
    reader.onabort = () => reject(new DOMException("Export Blob read was aborted", "AbortError"));
    reader.readAsArrayBuffer(blob);
  });
  return new Uint8Array(buffer);
}

type Read = { url: string; method: string; credentials: RequestInit["credentials"]; headers: Headers };
let client: QueryClient | undefined;
let previousOnline: boolean;
beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  activateOperationLifetime(createOperationLifetime(OWNER));
});
afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  onlineManager.setOnline(previousOnline);
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

function mount(list: () => Response | Promise<Response>, file?: (url: string) => Response) {
  const calls: Read[] = [];
  const blobs: Blob[] = [];
  const saved: { href: string; filename: string }[] = [];
  const revoke = vi.fn();
  vi.stubGlobal("URL", class extends URL {
    static createObjectURL(blob: Blob) {
      blobs.push(blob);
      return `blob:private-export-${blobs.length}`;
    }
    static revokeObjectURL = revoke;
  });
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
    saved.push({ href: this.href, filename: this.download });
  });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ url, method, credentials: init?.credentials, headers: new Headers(init?.headers) });
    if (method === "GET" && url === LIST) return list();
    if (method === "GET" && url.startsWith(`${LIST}/`) && file) return file(url);
    throw new Error(`Unexpected request ${method} ${url}`);
  }));
  const queryClient = new QueryClient({ defaultOptions: { queries: {
    retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
  } } });
  client = queryClient;
  const user = userEvent.setup();
  render(<QueryClientProvider client={queryClient}><PersonalDataExportCard /></QueryClientProvider>);
  return { queryClient, user, calls, blobs, saved, revoke };
}

const exportList = () => screen.findByRole("list", { name: "Your data exports" });
const requestButton = () => screen.getByRole("button", { name: "Export my data" });
const showMore = () => screen.findByRole("button", { name: "Show more exports" });
const rowMarker = (item: ReturnType<typeof ready>) => new RegExp(`\\b${item.recordCount} records\\b`);

async function rowFor(item: ReturnType<typeof ready>) {
  const list = within(await exportList());
  const marker = await list.findByText(rowMarker(item));
  const row = marker.closest("li");
  if (!row) throw new Error("Expected export history details in a list row");
  return within(row);
}

function expectProtectedRead(request: Read, url: string) {
  expect(request).toMatchObject({ url, method: "GET", credentials: "include" });
  expect(request.headers.get("x-capital-subject")).toBe(OWNER.subject);
}

it("reveals older exports, downloads the selected JSON and ZIP, and withdraws an older revoked ZIP after refusal", async () => {
  let revoked = false;
  const { user, calls, blobs, saved, revoke } = mount(
    () => listResponse(revoked ? [...history.slice(0, -1), unavailable(oldZip, "revoked")] : history),
    url => {
      if (url === oldJson.downloadUrl) return fileResponse(oldJson);
      if (url === oldZip.downloadUrl) {
        return revoked
          ? Response.json({ success: false, error: { code: "NOT_FOUND", message: "Export not found" } }, { status: 404 })
          : fileResponse(oldZip);
      }
      throw new Error(`Unexpected export download ${url}`);
    },
  );
  const first = within(await exportList());
  expect(first.getAllByRole("listitem")).toHaveLength(5);
  expect(first.queryByText(rowMarker(oldJson))).not.toBeInTheDocument();
  expect(first.queryByText(rowMarker(oldZip))).not.toBeInTheDocument();
  expect(first.getByText("Failed")).toBeVisible();
  await user.click(await showMore());

  for (const [index, item] of [oldJson, oldZip].entries()) {
    const download = (await rowFor(item)).getByRole("button", { name: downloadName });
    await waitFor(() => expect(download).toBeEnabled());
    await user.click(download);
    await waitFor(() => expect(saved[index]).toEqual({ href: `blob:private-export-${index + 1}`, filename: fileName(item) }));
    expectProtectedRead(calls[index + 1], item.downloadUrl);
    expect(blobs[index].type.replace(/;\s*/g, ";")).toBe(formatTypes[item.fileFormat].replace(/;\s*/g, ";"));
    expect(revoke).toHaveBeenCalledWith(`blob:private-export-${index + 1}`);
  }
  // Plain numbers: jsdom's and Node's Uint8Array never compare equal to each other.
  expect(Array.from(await blobBytes(blobs[0]))).toEqual(Array.from(new TextEncoder().encode(jsonContents)));
  expect(Array.from(await blobBytes(blobs[1]))).toEqual(Array.from(zipContents));
  expect(calls.map(({ url }) => url)).toEqual([LIST, oldJson.downloadUrl, oldZip.downloadUrl]);

  await user.click(screen.getByRole("button", { name: "Show fewer exports" }));
  expect(within(await exportList()).queryByText(rowMarker(oldZip))).not.toBeInTheDocument();
  await user.click(await showMore());
  const zip = (await rowFor(oldZip)).getByRole("button", { name: downloadName });
  await waitFor(() => expect(zip).toBeEnabled());
  revoked = true;
  await user.click(zip);
  await waitFor(() => expect(calls.map(({ url }) => url)).toEqual([LIST, oldJson.downloadUrl, oldZip.downloadUrl, oldZip.downloadUrl, LIST]));
  await waitFor(() => expect(toast.error).toHaveBeenCalledWith("Could not download your data export", expect.anything()));
  await waitFor(() => expect(requestButton()).toBeEnabled());
  expectProtectedRead(calls[3], oldZip.downloadUrl);
  if (!within(await exportList()).queryByText(rowMarker(oldZip))) await user.click(await showMore());
  const revokedRow = await rowFor(oldZip);
  expect(await revokedRow.findAllByText("No longer available")).not.toHaveLength(0);
  expect(revokedRow.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
  expect(saved).toHaveLength(2);
  expect(blobs).toHaveLength(2);
});

it.each([
  ["false success with an empty array", { success: false, data: [] }],
  ["non-array data", { success: true, data: { items: [] } }],
  ["a null entry", { success: true, data: [null] }],
  ["a null export ID", { success: true, data: [{ ...newest, id: null }] }],
  ["a repeated export ID", { success: true, data: [newest, { ...newest, recordCount: 112 }] }],
  ["a ready URL for a different ID", { success: true, data: [{ ...newest, downloadUrl: oldJson.downloadUrl }] }],
] as const)("reports a list failure for %s until an authoritative Retry succeeds", async (_case, malformed) => {
  const retry = Promise.withResolvers<Response>();
  let reads = 0;
  const { calls, user, saved } = mount(() => (++reads === 1 ? Response.json(malformed) : retry.promise));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Your previous exports could not be loaded.");
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
  expect(requestButton()).toBeDisabled();
  await user.click(within(alert).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(calls.map(({ url }) => url)).toEqual([LIST, LIST]));
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
  retry.resolve(listResponse([]));
  expect(await screen.findByText(emptyMessage)).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(saved).toEqual([]);
});

it("blocks stale actions during a warm invalid refresh and only restores older downloads from a valid Retry", async () => {
  const malformed = Promise.withResolvers<Response>();
  const recovery = Promise.withResolvers<Response>();
  let reads = 0;
  const { queryClient, calls, user, saved } = mount(() => {
    reads += 1;
    if (reads === 1) return listResponse(history);
    return reads === 2 ? malformed.promise : recovery.promise;
  }, url => {
    if (url === oldJson.downloadUrl) return fileResponse(oldJson);
    throw new Error(`Unexpected export download ${url}`);
  });
  const staleDownload = (await rowFor(newest)).getByRole("button", { name: downloadName });
  const request = requestButton();
  expect(staleDownload).toBeEnabled();
  expect(request).toBeEnabled();
  act(() => {
    void queryClient.refetchQueries({ queryKey: PERSONAL_EXPORTS_QUERY_KEY, exact: true });
    expect(queryClient.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)?.fetchStatus).toBe("fetching");
    // Click the previously enabled buttons before React renders the new read state.
    fireEvent.click(staleDownload);
    fireEvent.click(request);
  });
  await waitFor(() => expect(calls.map(({ url }) => url)).toEqual([LIST, LIST]));
  expect(queryClient.getMutationCache().getAll()).toEqual([]);
  malformed.resolve(Response.json({ success: true, data: [{ ...newest, downloadUrl: oldZip.downloadUrl }] }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Your previous exports could not be loaded.");
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
  expect(requestButton()).toBeDisabled();
  fireEvent.click(staleDownload);

  await user.click(within(alert).getByRole("button", { name: "Retry" }));
  await waitFor(() => expect(calls.map(({ url }) => url)).toEqual([LIST, LIST, LIST]));
  expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
  expect(requestButton()).toBeDisabled();
  expect(saved).toEqual([]);
  recovery.resolve(listResponse([unavailable(newest, "revoked"), ...history.slice(1)]));
  await exportList();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  if (!within(await exportList()).queryByText(rowMarker(oldJson))) await user.click(await showMore());
  const recoveredDownload = (await rowFor(oldJson)).getByRole("button", { name: downloadName });
  await waitFor(() => expect(recoveredDownload).toBeEnabled());
  expect((await rowFor(newest)).queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
  await user.click(recoveredDownload);
  await waitFor(() => expect(saved).toEqual([{ href: "blob:private-export-1", filename: fileName(oldJson) }]));
  expect(calls.map(({ url }) => url)).toEqual([LIST, LIST, LIST, oldJson.downloadUrl]);
});

it("keeps a legacy failed row and polls automatically from queued through preparing to ready", async () => {
  const queued = { ...unavailable(newest, "queued"), recordCount: null, sizeBytes: null };
  const running = { ...queued, status: "running" } satisfies PersonalExportItem;
  const replies = [queued, running, newest];
  let reads = 0;
  const { calls, saved } = mount(() => listResponse([replies[Math.min(reads++, 2)], historicalFailure]));
  expect(await screen.findByText("Queued")).toBeVisible();
  expect(screen.getByText("Failed")).toBeVisible();
  expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
  expect(await screen.findByText("Preparing", {}, { timeout: 6000 })).toBeVisible();
  expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
  const download = await screen.findByRole("button", { name: downloadName }, { timeout: 6000 });
  expect(download).toBeEnabled();
  expect(screen.getByText("Failed")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(calls.map(({ url, method }) => [url, method])).toEqual([[LIST, "GET"], [LIST, "GET"], [LIST, "GET"]]);
  expect(saved).toEqual([]);
}, 15_000);
