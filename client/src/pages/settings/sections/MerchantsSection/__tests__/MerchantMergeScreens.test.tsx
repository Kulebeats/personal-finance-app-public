/**
 * @vitest-environment jsdom
 *
 * J07: the merge screens offer only what the server accepts. A merge keeps the
 * primary merchant's name (the archived source still owns its own), an undone
 * or expired merge has no Undo button, and an archived merchant can be restored.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { useMergeMerchants, useUndoMerchantMerge } from "@/hooks/use-settings";
import { ArchivedMerchantsPanel } from "../components/ArchivedMerchantsPanel";
import { MergeHistoryPanel } from "../components/MergeHistoryPanel";
import { MergePreviewDialog } from "../components/MergePreviewDialog";
import { useMerchantHandlers } from "../hooks/useMerchantHandlers";
import type { MerchantsSectionState } from "../hooks/useMerchantsSectionState";

const json = (body: unknown): Response => ({
  ok: true, status: 200, headers: { get: () => "application/json" }, json: vi.fn().mockResolvedValue(body),
}) as unknown as Response;

const requests = vi.fn<(url: string, init?: RequestInit) => unknown>();

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const source = { id: "m1", name: "Shoprite Ltd", logoUrl: "https://example.com/source.png", transactionCount: 3 };
const target = { id: "m2", name: "Shoprite", logoUrl: null, transactionCount: 1 };

describe("merchant merge screens", () => {
  beforeEach(() => {
    clearCsrfToken();
    requests.mockReset();
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => Promise.resolve(
      json(String(input).includes("/csrf-token") ? { csrfToken: "test-csrf" } : { success: true, data: requests(String(input), init) }),
    )));
  });
  afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });

  it("offers Undo only for a merge that can still be undone", async () => {
    const mutate = vi.fn();
    const entry = (id: string, name: string, canUndo: boolean, undoExpiresAt: string) => ({
      id, sourceMerchantId: id, sourceMerchantName: name, targetMerchantId: "m2", targetMerchantName: "Shoprite", canUndo, undoExpiresAt,
    });
    render(<MergeHistoryPanel state={{
      data: { mergeHistory: { data: [
        entry("h1", "Open Shop", true, "2999-01-01T00:00:00.000Z"),
        entry("h2", "Undone Shop", false, "2999-01-01T00:00:00.000Z"),
        entry("h3", "Old Shop", true, "2020-01-01T00:00:00.000Z"),
      ] } },
      mutations: { undoMerge: { mutate, isPending: false } },
    } as unknown as MerchantsSectionState} />);

    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.getByText("Undone")).toBeInTheDocument();
    expect(screen.getByText("Undo period ended")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Undo merge of Open Shop into Shoprite" }));
    expect(mutate).toHaveBeenCalledWith("h1");
  });

  it("offers no name choice, and no merge until another merchant is included", () => {
    const state = (selection: Record<string, boolean>) => ({
      state: {
        mergePreviewGroup: [target, source], mergePreviewTarget: "m2", mergePreviewSelection: selection,
        mergePreviewLogoSource: "m2", mergingDuplicateKey: null,
      },
      actions: {},
    }) as unknown as MerchantsSectionState;
    const { rerender } = render(<MergePreviewDialog state={state({ m1: true, m2: true })} />);

    expect(screen.queryByRole("radio", { name: /use name/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Merge" })).toBeEnabled();
    rerender(<MergePreviewDialog state={state({ m1: false, m2: true })} />);
    expect(screen.getByRole("button", { name: "Merge" })).toBeDisabled();
  });

  it("applies the chosen logo, merges, and closes the dialog even when a merge is refused", async () => {
    const updateMerchant = { mutateAsync: vi.fn().mockResolvedValue({}) };
    const mergeMerchants = { mutateAsync: vi.fn().mockRejectedValue(new Error("refused")) };
    const resetMergePreview = vi.fn();
    const params = {
      formDialog: { state: {}, actions: {} },
      mergePreview: {
        state: {
          mergePreviewGroup: [target, source], mergePreviewTarget: "m2",
          mergePreviewSelection: { m1: true, m2: true }, mergePreviewLogoSource: "m1",
        },
        actions: { getDuplicateKey: () => "m1_m2", resetMergePreview },
        setMergingDuplicateKey: vi.fn(),
      },
      bulkActions: { actions: { setBulkSelection: vi.fn(), setBulkMergeTarget: vi.fn() } },
      mutations: { updateMerchant, mergeMerchants },
      merchants: [], mergeSource: null, setMergeSource: vi.fn(), setIsApplyingLogoPresets: vi.fn(),
    } as unknown as Parameters<typeof useMerchantHandlers>[0];

    await useMerchantHandlers(params).handleMergePreviewConfirm();

    expect(updateMerchant.mutateAsync).toHaveBeenCalledWith({ id: "m2", data: { logoUrl: source.logoUrl } });
    expect(mergeMerchants.mutateAsync).toHaveBeenCalledWith({ sourceId: "m1", targetId: "m2" });
    expect(resetMergePreview).toHaveBeenCalled();
  });

  it("says how many transactions a merge moved and an undo moved back or left", async () => {
    const success = vi.spyOn(toast, "success");
    requests.mockImplementation((url) => url.endsWith("/undo")
      ? { restoredTransactionCount: 1, skippedTransactionCount: 1 }
      : { merged: true, targetMerchantId: "m2", mergeHistoryId: "h1", mergedTransactionCount: 2 });
    const { result } = renderHook(() => ({ merge: useMergeMerchants(), undo: useUndoMerchantMerge() }), { wrapper });

    await act(async () => { await result.current.merge.mutateAsync({ sourceId: "m1", targetId: "m2" }); });
    expect(success).toHaveBeenLastCalledWith("Merchants merged successfully", { description: "Moved 2 transactions." });
    await act(async () => { await result.current.undo.mutateAsync("h1"); });
    expect(success).toHaveBeenLastCalledWith("Merge undone", {
      description: "Moved back 1 transaction. Left 1 transaction changed since the merge.",
    });
  });

  it("reads archived merchants only when asked, and restores one", async () => {
    requests.mockImplementation((_url, init) => init?.method === "PUT"
      ? { merchant: { ...source, isActive: true } }
      : { merchants: [{ ...source, isActive: false }, { ...target, isActive: true }] });
    render(<ArchivedMerchantsPanel />, { wrapper });
    expect(requests).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Show archived merchants" }));
    const panel = screen.getByRole("region", { name: "Archived merchants" });
    await userEvent.click(await within(panel).findByRole("button", { name: "Restore Shoprite Ltd" }));

    expect(within(panel).queryByText("Shoprite")).not.toBeInTheDocument();
    await waitFor(() => expect(requests).toHaveBeenCalledWith(
      "/api/merchants/m1", expect.objectContaining({ method: "PUT", body: JSON.stringify({ isActive: true }) }),
    ));
  });
});
