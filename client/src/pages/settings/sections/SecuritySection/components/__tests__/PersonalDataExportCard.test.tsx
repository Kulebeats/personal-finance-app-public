import React from "react";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi, beforeEach } from "vitest";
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
const exportListPath = "/settings/privacy/exports";
const downloadName = /^Download the export/;

function renderCard(client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) {
  return { client, ...render(<QueryClientProvider client={client}><PersonalDataExportCard /></QueryClientProvider>) };
}

describe("PersonalDataExportCard", () => {
  beforeEach(() => {
    mocks.apiCall.mockReset();
    mocks.downloadProtectedResource.mockReset();
  });

  afterEach(() => { vi.unstubAllGlobals(); });

  it("requests a new export with a POST and downloads a ready one through the authenticated fetch", async () => {
    mocks.apiCall.mockImplementation(async (endpoint: string) =>
      endpoint === "/settings/privacy/exports" ? { success: true, data: [ready, expired] } : { success: true, data: ready });
    mocks.downloadProtectedResource.mockResolvedValue(undefined);
    renderCard();

    const downloads = await screen.findAllByRole("button", { name: /^Download the export/ });
    // Only the ready export offers a download.
    expect(downloads).toHaveLength(1);
    expect(screen.getByText(/^Expired · 12 records$/)).toBeTruthy();

    await userEvent.click(downloads[0]);
    await waitFor(() => expect(mocks.downloadProtectedResource).toHaveBeenCalledWith(ready.downloadUrl));

    await userEvent.click(screen.getByRole("button", { name: "Export my data" }));
    await waitFor(() => expect(mocks.apiCall).toHaveBeenCalledWith("/settings/privacy/export", { method: "POST", body: "{}" }));
  });

  it("shows a queued export without a download, then offers it once the list reports it ready", async () => {
    const queued: PersonalExportItem = { ...ready, status: "queued", downloadUrl: null, recordCount: null, sizeBytes: null };
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [queued] }).mockResolvedValue({ success: true, data: [ready] });
    renderCard();

    expect(await screen.findByText("Queued")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Download the export/ })).toBeNull();
    expect(screen.getByText(/Waiting to start/)).toBeTruthy();

    // The list is polled while an export is in progress.
    expect(await screen.findByRole("button", { name: /^Download the export/ }, { timeout: 5000 })).toBeTruthy();
  });

  it("keeps polling after an accepted request when the first list refresh fails", async () => {
    const queued: PersonalExportItem = { ...ready, status: "queued", downloadUrl: null, recordCount: null, sizeBytes: null };
    let lists = 0;
    mocks.apiCall.mockImplementation(async (endpoint: string) => {
      if (endpoint === "/settings/privacy/export") return { success: true, data: queued };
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
    const retry = within(alert).getByRole("button", { name: "Retry", exact: true });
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

    await userEvent.click(within(alert).getByRole("button", { name: "Retry", exact: true }));
    const retry = within(await screen.findByRole("alert")).getByRole("button", { name: "Retry", exact: true });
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
    const finished: PersonalExportItem = {
      ...ready, id: "33333333-3333-4333-8333-333333333333", createdAt: "2026-11-19T08:00:00Z",
      downloadUrl: "/api/settings/privacy/exports/33333333-3333-4333-8333-333333333333/download",
    };
    const accepted = { ...finished, status: "queued", downloadUrl: null } satisfies PersonalExportItem;
    const post = Promise.withResolvers<{ success: boolean; data: PersonalExportItem }>();
    const recheck = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    const replacement = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [ready, otherReady] })
      .mockReturnValueOnce(post.promise).mockReturnValueOnce(recheck.promise).mockReturnValueOnce(replacement.promise);
    mocks.downloadProtectedResource.mockRejectedValueOnce(Object.assign(new Error("Export expired"), { status: 410, code: "EXPORT_EXPIRED" }));

    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    try {
      const { client } = renderCard();
      const [first, second] = await screen.findAllByRole("button", { name: downloadName });
      const request = screen.getByRole("button", { name: "Export my data" });
      await userEvent.click(request);
      await userEvent.click(first);
      const firstCalls = [[exportListPath], ["/settings/privacy/export", { method: "POST", body: "{}" }], [exportListPath]];
      await waitFor(() => expect(mocks.apiCall.mock.calls).toEqual(firstCalls));

      await act(async () => {
        onlineManager.setOnline(false);
        post.resolve({ success: true, data: accepted });
      });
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
      expect(mocks.apiCall.mock.calls).toEqual(firstCalls);

      await act(async () => { onlineManager.setOnline(true); });
      const expectedCalls = [...firstCalls, [exportListPath]];
      await waitFor(() => expect(mocks.apiCall.mock.calls).toEqual(expectedCalls));
      await expectActionsBlocked();
      expect(mocks.apiCall.mock.calls).toEqual(expectedCalls);

      await act(async () => { replacement.resolve({ success: true, data: [finished, { ...expired, id: ready.id }, otherReady] }); });
      expect(await screen.findByText("Expired", { exact: true })).toBeVisible();
      expect(first).not.toBeInTheDocument();
      await waitFor(() => expect(request).toBeEnabled());
      expect(second).toBeEnabled();
      expect(mocks.apiCall.mock.calls).toEqual(expectedCalls);
      expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
    } finally {
      onlineManager.setOnline(wasOnline);
    }
  });

  it("blocks actions on remount when a download invalidated the inactive list", async () => {
    const failedDownload = Promise.withResolvers<void>();
    const remountRead = Promise.withResolvers<{ success: boolean; data: PersonalExportItem[] }>();
    mocks.apiCall.mockResolvedValueOnce({ success: true, data: [ready] }).mockReturnValueOnce(remountRead.promise);
    mocks.downloadProtectedResource.mockReturnValueOnce(failedDownload.promise);
    const { client, unmount } = renderCard();
    await userEvent.click(await screen.findByRole("button", { name: downloadName }));
    await waitFor(() => expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl));
    unmount();

    await act(async () => { failedDownload.reject(Object.assign(new Error("Export expired"), { status: 410, code: "EXPORT_EXPIRED" })); });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(client.getQueryState(PERSONAL_EXPORTS_QUERY_KEY)).toMatchObject({ isInvalidated: true, fetchStatus: "idle" });
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath]]);

    renderCard(client);
    const request = screen.getByRole("button", { name: "Export my data" });
    const download = screen.getByRole("button", { name: downloadName });
    expect(request).toBeDisabled();
    expect(download).toBeDisabled();
    await userEvent.click(download);
    await userEvent.click(request);
    expect(mocks.downloadProtectedResource).toHaveBeenCalledExactlyOnceWith(ready.downloadUrl);
    expect(mocks.apiCall.mock.calls).toEqual([[exportListPath], [exportListPath]]);

    await act(async () => { remountRead.resolve({ success: true, data: [{ ...expired, id: ready.id }] }); });
    expect(await screen.findByText("Expired", { exact: true })).toBeVisible();
    expect(download).not.toBeInTheDocument();
    expect(request).toBeEnabled();
  });
});
