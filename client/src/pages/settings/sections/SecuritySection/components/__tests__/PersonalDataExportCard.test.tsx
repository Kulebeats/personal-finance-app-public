import React from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
import { toast } from "sonner";
import type { PersonalExportItem } from "@shared/personal-data-export";
import { PERSONAL_EXPORTS_QUERY_KEY } from "@/hooks/usePersonalDataExport";

const mocks = vi.hoisted(() => ({
  apiCall: vi.fn(),
  downloadProtectedResource: vi.fn(),
}));
vi.mock("@/lib/api", () => ({ apiCall: mocks.apiCall }));
vi.mock("@/lib/protected-media", () => ({ downloadProtectedResource: mocks.downloadProtectedResource }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

import { PersonalDataExportCard } from "../PersonalDataExportCard";

const ready: PersonalExportItem = {
  id: "11111111-1111-4111-8111-111111111111", status: "ready", fileFormat: "json",
  createdAt: "2026-11-17T08:00:00Z", expiresAt: "2026-11-24T08:00:00Z", sizeBytes: 2048, recordCount: 12,
  sections: null, downloadUrl: "/api/settings/privacy/exports/11111111-1111-4111-8111-111111111111/download",
};
const expired: PersonalExportItem = {
  ...ready, id: "22222222-2222-4222-8222-222222222222", status: "expired", downloadUrl: null,
};
const otherReady: PersonalExportItem = {
  ...ready, id: expired.id, createdAt: "2026-11-18T08:00:00Z", downloadUrl: `/api/settings/privacy/exports/${expired.id}/download`,
};
const newReady: PersonalExportItem = {
  ...ready, id: "33333333-3333-4333-8333-333333333333", createdAt: "2026-11-19T08:00:00Z", fileFormat: "zip",
  downloadUrl: "/api/settings/privacy/exports/33333333-3333-4333-8333-333333333333/download",
};
const queuedExport = (item: PersonalExportItem): PersonalExportItem => ({
  ...item, status: "queued", fileFormat: "zip", downloadUrl: null, expiresAt: null, sizeBytes: null, recordCount: null, sections: null,
});
const exportListPath = "/settings/privacy/exports";
const requestPath = "/settings/privacy/export";
const requestOptions = { method: "POST", body: "{}" };
const downloadName = /^Download the export/;
const requestButton = () => screen.getByRole("button", { name: "Export my data" });
const downloadButton = () => screen.getByRole("button", { name: downloadName });
const listFilter = { queryKey: PERSONAL_EXPORTS_QUERY_KEY, exact: true } as const;
type ApiCallArgs = Parameters<typeof import("@/lib/api").apiCall>;

// Keep GET call checks exact. The POST also carries its protected pre-send callback.
const apiPaths = () => mocks.apiCall.mock.calls.map(call => call[0] === requestPath ? call.slice(0, 2) : call);
const requests = () => apiPaths().filter(([path]) => path === requestPath);
const downloadPaths = () => mocks.downloadProtectedResource.mock.calls.map(call => call.slice(0, 1));

function renderCard(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return { client, ...render(<QueryClientProvider client={client}><PersonalDataExportCard /></QueryClientProvider>) };
}

describe("PersonalDataExportCard", () => {
  let previousOnline: boolean;

  beforeEach(() => {
    previousOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    vi.clearAllMocks();
    mocks.apiCall.mockReset();
    mocks.downloadProtectedResource.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    onlineManager.setOnline(previousOnline);
    vi.unstubAllGlobals();
  });

  it("requests a new export with a POST and downloads a ready one through the authenticated fetch", async () => {
    mocks.apiCall.mockImplementation(async (...call: ApiCallArgs) => {
      if (call[0] === exportListPath) return { success: true, data: [ready, expired] };
      call[5]?.("send");
      return { success: true, data: queuedExport(newReady) };
    });
    mocks.downloadProtectedResource.mockResolvedValue(undefined);
    renderCard();

    const downloads = await screen.findAllByRole("button", { name: /^Download the export/ });
    // Only the ready export offers a download.
    expect(downloads).toHaveLength(1);
    expect(screen.getByText(/^Expired · 12 records$/)).toBeTruthy();

    await userEvent.click(downloads[0]);
    await waitFor(() => expect(mocks.downloadProtectedResource).toHaveBeenCalledWith(ready.downloadUrl));

    await userEvent.click(screen.getByRole("button", { name: "Export my data" }));
    await waitFor(() => expect(apiPaths()).toContainEqual([requestPath, requestOptions]));
  });

  it("shows a queued export without a download, then offers it once the list reports it ready", async () => {
    const queued = queuedExport(ready);
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [queued] }).mockResolvedValue({ success: true, data: [ready] });
    renderCard();

    expect(await screen.findByText("Queued")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Download the export/ })).toBeNull();
    expect(screen.getByText(/Waiting to start/)).toBeTruthy();

    // The list is polled while an export is in progress.
    expect(await screen.findByRole("button", { name: /^Download the export/ }, { timeout: 5000 })).toBeTruthy();
  });

  it("keeps polling after an accepted request when the first list refresh fails", async () => {
    const queued = queuedExport(ready);
    let lists = 0;
    mocks.apiCall.mockImplementation(async (...call: ApiCallArgs) => {
      if (call[0] === requestPath) {
        call[5]?.("send");
        return { success: true, data: queued };
      }
      lists += 1;
      if (lists === 1) return { success: true, data: [] };
      if (lists === 2) throw new Error("network");
      return { success: true, data: [ready] };
    });
    renderCard();
    expect(await screen.findByText("You have not exported your data yet.")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Export my data" }));

    // The refresh right after the POST fails; the accepted export keeps the list polling until it is ready.
    expect(await screen.findByRole("button", { name: /^Download the export/ }, { timeout: 8000 })).toBeTruthy();
  }, 15000);

  it("says so when there are no exports yet", async () => {
    mocks.apiCall.mockResolvedValue({ success: true, data: [] });
    renderCard();
    expect(await screen.findByText("You have not exported your data yet.")).toBeTruthy();
  });

  it.each(["query connectivity", "browser connectivity"] as const)(
    "blocks both actions after a cached list loses %s and waits for new clicks after remount", async (source) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
      const browserOnline = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
      const accepted = queuedExport(otherReady);
      mocks.apiCall.mockImplementation(async (...call: ApiCallArgs) => {
        if (call[0] === exportListPath) return { success: true, data: [ready] };
        call[5]?.("send");
        return { success: true, data: accepted };
      });
      mocks.downloadProtectedResource.mockResolvedValue(undefined);

      const firstView = renderCard(client);
      const download = await screen.findByRole("button", { name: downloadName });
      const request = requestButton();
      expect(request).toBeEnabled();
      expect(download).toBeEnabled();
      expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)).toMatchObject({ status: "success", fetchStatus: "idle" });

      act(() => {
        if (source === "query connectivity") onlineManager.setOnline(false);
        else {
          browserOnline.mockReturnValue(false);
          window.dispatchEvent(new Event("offline"));
          onlineManager.setOnline(true);
        }
        // An event can arrive before React commits the disabled buttons.
        request.click();
        download.click();
      });
      if (source === "browser connectivity") expect(onlineManager.isOnline()).toBe(true);
      expect(request).toBeDisabled();
      expect(download).toBeDisabled();
      expect(client.getMutationCache().getAll()).toEqual([]);
      expect(apiPaths()).toEqual([[exportListPath]]);
      expect(downloadPaths()).toEqual([]);

      firstView.unmount();
      renderCard(client);
      expect(requestButton()).toBeDisabled();
      expect(downloadButton()).toBeDisabled();
      await act(async () => {
        if (source === "browser connectivity") {
          browserOnline.mockReturnValue(true);
          window.dispatchEvent(new Event("online"));
        }
        onlineManager.setOnline(true);
        await client.resumePausedMutations();
      });
      await waitFor(() => expect(requestButton()).toBeEnabled());
      expect(downloadButton()).toBeEnabled();
      expect(client.getMutationCache().getAll()).toEqual([]);
      expect(requests()).toEqual([]);
      expect(downloadPaths()).toEqual([]);

      await userEvent.click(downloadButton());
      await waitFor(() => expect(downloadPaths()).toEqual([[ready.downloadUrl]]));
      await userEvent.click(requestButton());
      await waitFor(() => expect(requests()).toEqual([[requestPath, requestOptions]]));
    },
  );

  it("retires a held request through disconnect and reconnect while waiting for the initial CSRF token", async () => {
    const held = Promise.withResolvers<void>();
    const dispatched: string[] = [];
    const accepted = queuedExport(otherReady);
    let attempts = 0;
    mocks.apiCall.mockImplementation(async (...call: ApiCallArgs) => {
      const [endpoint] = call;
      if (endpoint === exportListPath) return { success: true, data: [ready] };
      if (endpoint !== requestPath) throw new Error(`Unexpected export API route: ${endpoint}`);
      if (++attempts === 1) await held.promise;
      call[5]?.("send");
      dispatched.push(endpoint);
      return { success: true, data: accepted };
    });
    const { client } = renderCard();
    await screen.findByRole("button", { name: downloadName });
    await userEvent.click(requestButton());
    await waitFor(() => expect(attempts).toBe(1));
    const post = mocks.apiCall.mock.calls.find(([path]) => path === requestPath);
    expect(post?.slice(0, 3)).toEqual([requestPath, requestOptions, true]);
    expect(post?.[5]).toEqual(expect.any(Function));
    expect(dispatched).toEqual([]);

    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      held.resolve();
    });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await waitFor(() => expect(requestButton()).toBeEnabled());
    expect(dispatched).toEqual([]);
    expect(requests()).toEqual([[requestPath, requestOptions]]);
    expect(toast.success).not.toHaveBeenCalled();
    expect(downloadPaths()).toEqual([]);

    await userEvent.click(requestButton());
    await waitFor(() => expect(dispatched).toEqual([requestPath]));
    expect(requests()).toEqual([[requestPath, requestOptions], [requestPath, requestOptions]]);
  });

  it.each([false, true])("checks consent again after real API step-up (disconnect: %s)", async disconnect => {
    const { apiCall, clearCsrfToken, registerStepUpHandler } = await vi.importActual<typeof import("@/lib/api")>("@/lib/api");
    const verified = Promise.withResolvers<boolean>();
    const stepUp = vi.fn(() => verified.promise);
    const dispatched: unknown[] = [];
    clearCsrfToken();
    registerStepUpHandler(stepUp);
    mocks.apiCall.mockImplementation(apiCall);
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      if (path === "/api/csrf-token") return Response.json({ csrfToken: "export-test-token" });
      if (path === `/api${exportListPath}`) return Response.json({ success: true, data: dispatched.length > 1 ? [newReady] : [] });
      if (path !== `/api${requestPath}` || init?.method !== "POST") throw new Error(`Unexpected export request: ${path}`);
      dispatched.push(JSON.parse(String(init.body)));
      if (dispatched.length === 1) return Response.json({ success: false, error: { code: "STEP_UP_REQUIRED" } }, { status: 401 });
      return Response.json({ success: true, data: queuedExport(newReady) }, { status: 202 });
    }));

    try {
      const { client } = renderCard();
      await screen.findByText("You have not exported your data yet.");
      await userEvent.click(requestButton());
      await waitFor(() => expect(stepUp).toHaveBeenCalledExactlyOnceWith("SETTINGS"));
      expect(dispatched).toEqual([{}]);

      await act(async () => {
        if (disconnect) {
          onlineManager.setOnline(false);
          onlineManager.setOnline(true);
        }
        verified.resolve(true);
      });
      await waitFor(() => expect(client.isMutating()).toBe(0));
      expect(requests()).toEqual([[requestPath, requestOptions]]);
      if (disconnect) {
        expect(dispatched).toEqual([{}]);
        expect(toast.success).not.toHaveBeenCalled();
        await waitFor(() => expect(requestButton()).toBeEnabled());
        await userEvent.click(requestButton());
        await waitFor(() => expect(requests()).toEqual([[requestPath, requestOptions], [requestPath, requestOptions]]));
      }
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
      expect(dispatched).toEqual([{}, {}]);
    } finally {
      verified.resolve(false);
      registerStepUpHandler(null);
      clearCsrfToken();
    }
  });

  it.each([
    { name: "a lost reply", reply: () => { throw new TypeError("Connection lost after dispatch"); } },
    { name: "a successful envelope missing export data", reply: () => ({ success: true }) },
    { name: "a failed export in the acknowledgement", reply: () => ({ success: true, data: { ...queuedExport(newReady), status: "failed" } }) },
    { name: "an HTTP 503 reply", reply: () => { throw Object.assign(new Error("Unavailable"), { status: 503 }); } },
    { name: "an active-export conflict", reply: () => { throw Object.assign(new Error("Active export"), { status: 409 }); } },
  ])(
    "rechecks the list after $name without sending another POST or claiming success", async ({ reply }) => {
      const recheck = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
      let listReads = 0;
      const dispatched: string[] = [];
      mocks.apiCall.mockImplementation(async (...call: ApiCallArgs) => {
        const [endpoint] = call;
        if (endpoint === exportListPath) {
          if (++listReads === 1) return { success: true, data: [] };
          if (listReads === 2) return recheck.promise;
          throw new Error("Unexpected second list recheck");
        }
        if (endpoint !== requestPath) throw new Error(`Unexpected export API route: ${endpoint}`);
        call[5]?.("send");
        dispatched.push(endpoint);
        return reply();
      });
      const { client } = renderCard();
      await screen.findByText("You have not exported your data yet.");
      await userEvent.click(requestButton());
      await waitFor(() => expect(apiPaths()).toEqual([[exportListPath], [requestPath, requestOptions], [exportListPath]]));
      expect(dispatched).toEqual([requestPath]);
      expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)?.fetchStatus).toBe("fetching");
      await waitFor(() => expect(client.isMutating()).toBe(0));
      await waitFor(() => expect(requestButton()).toBeDisabled());
      await userEvent.click(requestButton());
      expect(requests()).toEqual([[requestPath, requestOptions]]);
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();

      await act(async () => { recheck.resolve({ success: true, data: [ready] }); });
      const list = await screen.findByRole("list", { name: "Your data exports" });
      expect(within(list).getByText("Ready", { exact: true })).toBeVisible();
      expect(within(list).getByRole("button", { name: downloadName })).toBeEnabled();
      expect(requestButton()).toBeEnabled();
      expect(apiPaths()).toEqual([[exportListPath], [requestPath, requestOptions], [exportListPath]]);
      expect(toast.success).not.toHaveBeenCalled();
      expect(downloadPaths()).toEqual([]);
    },
  );

  it.each([
    { name: "an accepted request", accepted: true },
    { name: "a lost request reply", accepted: false },
  ])("ignores an older list response across remount after $name", async ({ accepted }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const post = Promise.withResolvers<{ success: boolean; data: PersonalExportItem }>();
    const staleRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    const remountRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    const queued = queuedExport(newReady);
    let listReads = 0;
    mocks.apiCall.mockImplementation(async (...call: ApiCallArgs) => {
      const [endpoint] = call;
      if (endpoint === requestPath) {
        call[5]?.("send");
        return post.promise;
      }
      if (endpoint !== exportListPath) throw new Error(`Unexpected export API route: ${endpoint}`);
      if (++listReads === 1) return { success: true, data: [ready] };
      if (listReads === 2) return staleRead.promise;
      if (listReads === 3) return remountRead.promise;
      throw new Error("Unexpected additional export list read");
    });

    const { unmount } = renderCard(client);
    await screen.findByRole("button", { name: downloadName });
    await userEvent.click(requestButton());
    await waitFor(() => expect(requests()).toEqual([[requestPath, requestOptions]]));
    let refresh!: Promise<void>;
    act(() => { refresh = client.refetchQueries(listFilter); });
    const callsBeforeRemount = [[exportListPath], [requestPath, requestOptions], [exportListPath]];
    await waitFor(() => expect(apiPaths()).toEqual(callsBeforeRemount));
    unmount();
    expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)?.fetchStatus).toBe("fetching");

    await act(async () => {
      if (accepted) post.resolve({ success: true, data: queued });
      else post.reject(new TypeError("Connection lost after dispatch"));
    });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(toast.success).toHaveBeenCalledTimes(accepted ? 1 : 0);
    if (!accepted) expect(toast.error).toHaveBeenCalledWith("Could not confirm your export request", expect.anything());
    await act(async () => {
      staleRead.resolve({ success: true, data: [] });
      await refresh;
    });
    expect(apiPaths()).toEqual(callsBeforeRemount);
    expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)).toMatchObject({ isInvalidated: true, fetchStatus: "idle" });
    expect(client.getQueryData(PERSONAL_EXPORTS_QUERY_KEY)).toEqual(accepted ? [queued, ready] : [ready]);

    renderCard(client);
    const expectedCalls = [...callsBeforeRemount, [exportListPath]];
    await waitFor(() => expect(apiPaths()).toEqual(expectedCalls));
    for (const button of [requestButton(), downloadButton()]) {
      expect(button).toBeDisabled();
      await userEvent.click(button);
    }
    expect(apiPaths()).toEqual(expectedCalls);
    expect(downloadPaths()).toEqual([]);

    await act(async () => { remountRead.resolve({ success: true, data: [newReady] }); });
    await waitFor(() => expect(requestButton()).toBeEnabled());
    expect(downloadButton()).toBeEnabled();
    expect(client.getQueryData(PERSONAL_EXPORTS_QUERY_KEY)).toEqual([newReady]);
    expect(apiPaths()).toEqual(expectedCalls);
    expect(downloadPaths()).toEqual([]);
  });

  it("waits for the first list when mounted offline and shows the exports after reconnecting", async () => {
    const firstRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockReturnValueOnce(firstRead.promise);
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    try {
      const { client } = renderCard();
      await waitFor(() => expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)?.fetchStatus).toBe("paused"));
      expect(screen.queryByText("You have not exported your data yet.")).not.toBeInTheDocument();
      expect(mocks.apiCall).not.toHaveBeenCalled();

      await act(async () => { onlineManager.setOnline(true); });
      await waitFor(() => expect(mocks.apiCall.mock.calls).toEqual([[exportListPath]]));
      expect(screen.queryByRole("list", { name: "Your data exports" })).not.toBeInTheDocument();
      await act(async () => { firstRead.resolve({ success: true, data: [ready] }); });
      const list = await screen.findByRole("list", { name: "Your data exports" });
      expect(within(list).getByRole("button", { name: downloadName })).toBeEnabled();
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  it("announces an initial list failure and retries the GET to an empty list", async () => {
    const retryRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockRejectedValueOnce(new Error("List unavailable"))
      .mockReturnValueOnce(retryRead.promise);
    renderCard();

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your previous exports could not be loaded.");
    expect(screen.queryByText("You have not exported your data yet.")).not.toBeInTheDocument();
    const retry = within(alert).getByRole("button", { name: "Retry" });
    await userEvent.click(retry);
    await waitFor(() => expect(retry).toBeDisabled());
    expect(screen.getByRole("alert")).toBeVisible();

    await act(async () => { retryRead.resolve({ success: true, data: [] }); });
    expect(await screen.findByText("You have not exported your data yet.")).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]);
    expect(mocks.downloadProtectedResource).not.toHaveBeenCalled();
  });

  it("withholds the stale ready export after a 410 and failed list refresh until Retry succeeds", async () => {
    const refresh = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    const retryRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [ready] })
      .mockReturnValueOnce(refresh.promise)
      .mockReturnValueOnce(retryRead.promise);
    const { downloadProtectedResource } = await vi.importActual<typeof import("@/lib/protected-media")>("@/lib/protected-media");
    mocks.downloadProtectedResource.mockImplementationOnce(downloadProtectedResource);
    const fetchDownload = vi.fn(async () => Response.json({ error: { code: "EXPORT_EXPIRED" } }, { status: 410 }));
    vi.stubGlobal("fetch", fetchDownload);
    renderCard();

    const download = await screen.findByRole("button", { name: downloadName });
    await userEvent.click(download);
    await waitFor(() => expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]));
    expect(download).toBeDisabled();
    await act(async () => { refresh.reject(new Error("List unavailable")); });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Your previous exports could not be loaded.");
    expect(screen.queryByText("Ready", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]);

    await userEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    const retry = within(await screen.findByRole("alert")).getByRole("button", { name: "Retry" });
    await waitFor(() => expect(retry).toBeDisabled());
    await userEvent.click(retry);
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath], [exportListPath]]);
    expect(screen.queryByText("Ready", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();

    await act(async () => { retryRead.resolve({ success: true, data: [{ ...expired, id: ready.id }] }); });
    expect(await screen.findByText("Expired", { exact: true })).toBeVisible();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText("Ready", { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: downloadName })).not.toBeInTheDocument();
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath], [exportListPath]]);
    expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
    expect(fetchDownload).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl, expect.objectContaining({ credentials: "include" }));
  });

  it("blocks both ready downloads until the first download and its recheck settle", async () => {
    const firstDownload = Promise.withResolvers<void>();
    const refresh = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [ready, otherReady] }).mockReturnValueOnce(refresh.promise);
    mocks.downloadProtectedResource.mockReturnValueOnce(firstDownload.promise).mockResolvedValue(undefined);
    renderCard();

    const [first, second] = await screen.findAllByRole("button", { name: downloadName });
    expect(first).toBeEnabled();
    expect(second).toBeEnabled();
    await userEvent.click(first);
    await waitFor(() => expect(first).toBeDisabled());
    expect(second).toBeDisabled();

    await act(async () => { firstDownload.reject(Object.assign(new Error("Export expired"), { status: 410, code: "EXPORT_EXPIRED" })); });
    await waitFor(() => expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]));
    expect(first).toBeDisabled();
    expect(second).toBeDisabled();
    await userEvent.click(second);
    await userEvent.click(first);
    expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);

    await act(async () => { refresh.resolve({ success: true, data: [{ ...expired, id: ready.id }, otherReady] }); });
    expect(await screen.findByText("Expired", { exact: true })).toBeVisible();
    expect(first).not.toBeInTheDocument();
    const remaining = screen.getByRole("button", { name: downloadName });
    await waitFor(() => expect(remaining).toBeEnabled());
    expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
    await userEvent.click(remaining);
    await waitFor(() => expect(mocks.downloadProtectedResource.mock.calls).toEqual([[ready.downloadUrl], [otherReady.downloadUrl]]));
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]);
  });

  it("blocks export actions until the GET that replaces a download recheck settles", async () => {
    const finished = newReady;
    const accepted = queuedExport(finished);
    const post = Promise.withResolvers<{ success: boolean; data: PersonalExportItem }>();
    const recheck = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    const replacement = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [ready, otherReady] })
      .mockImplementationOnce((...call: ApiCallArgs) => { call[5]?.("send"); return post.promise; })
      .mockReturnValueOnce(recheck.promise).mockReturnValueOnce(replacement.promise);
    mocks.downloadProtectedResource.mockRejectedValueOnce(Object.assign(new Error("Export expired"), { status: 410, code: "EXPORT_EXPIRED" }));

    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    try {
      const { client } = renderCard();
      const [first, second] = await screen.findAllByRole("button", { name: downloadName });
      const request = screen.getByRole("button", { name: "Export my data" });
      await userEvent.click(request);
      await userEvent.click(first);
      const firstCalls = [[exportListPath], [requestPath, requestOptions], [exportListPath]];
      await waitFor(() => expect(apiPaths()).toEqual(firstCalls));

      await act(async () => {
        onlineManager.setOnline(false);
        post.resolve({ success: true, data: accepted });
      });
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(1));
      expect(client.getQueryData(PERSONAL_EXPORTS_QUERY_KEY)).toContainEqual(accepted);
      await waitFor(() => expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)?.fetchStatus).toBe("paused"));
      await waitFor(() => expect(request).toHaveTextContent("Export my data"));
      await act(async () => { recheck.resolve({ success: true, data: [ready, otherReady] }); });

      const expectActionsBlocked = async () => {
        for (const button of [request, first, second]) {
          expect(button).toBeDisabled();
          await userEvent.click(button);
        }
        expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
      };
      await expectActionsBlocked();
      expect(apiPaths()).toEqual(firstCalls);

      await act(async () => { onlineManager.setOnline(true); });
      const expectedCalls = [...firstCalls, [exportListPath]];
      await waitFor(() => expect(apiPaths()).toEqual(expectedCalls));
      await expectActionsBlocked();
      expect(apiPaths()).toEqual(expectedCalls);

      await act(async () => { replacement.resolve({ success: true, data: [finished, { ...expired, id: ready.id }, otherReady] }); });
      expect(await screen.findByText("Expired", { exact: true })).toBeVisible();
      expect(first).not.toBeInTheDocument();
      await waitFor(() => expect(request).toBeEnabled());
      expect(second).toBeEnabled();
      expect(apiPaths()).toEqual(expectedCalls);
      expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  it("blocks actions on remount after a failed download supersedes an older list read", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const failedDownload = Promise.withResolvers<void>();
    const staleRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    const remountRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [ready] })
      .mockReturnValueOnce(staleRead.promise).mockReturnValueOnce(remountRead.promise);
    mocks.downloadProtectedResource.mockReturnValueOnce(failedDownload.promise);
    const { unmount } = renderCard(client);
    await userEvent.click(await screen.findByRole("button", { name: downloadName }));
    await waitFor(() => expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl));
    let refresh!: Promise<void>;
    act(() => { refresh = client.refetchQueries(listFilter); });
    await waitFor(() => expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]));
    unmount();
    expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)?.fetchStatus).toBe("fetching");

    await act(async () => { failedDownload.reject(Object.assign(new Error("Export expired"), { status: 410, code: "EXPORT_EXPIRED" })); });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    await act(async () => {
      staleRead.resolve({ success: true, data: [ready] });
      await refresh;
    });
    expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)).toMatchObject({ isInvalidated: true, fetchStatus: "idle" });
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]);

    renderCard(client);
    const request = screen.getByRole("button", { name: "Export my data" });
    const download = screen.getByRole("button", { name: downloadName });
    expect(request).toBeDisabled();
    expect(download).toBeDisabled();
    await userEvent.click(download);
    await userEvent.click(request);
    expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath], [exportListPath]]);

    await act(async () => { remountRead.resolve({ success: true, data: [{ ...expired, id: ready.id }] }); });
    expect(await screen.findByText("Expired", { exact: true })).toBeVisible();
    expect(download).not.toBeInTheDocument();
    expect(request).toBeEnabled();
  });
});
