import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedViewResponse } from "@shared/saved-views";
import { SharedViewsCard } from "../SharedViewsCard";
import { SAVED_VIEWS_PATH, savedViewsKey } from "../useSavedViews";

const mocks = vi.hoisted(() => ({ read: vi.fn(), write: vi.fn(), navigate: vi.fn() }));
vi.mock("wouter", async (original) => ({
  ...(await original<typeof import("wouter")>()), useLocation: () => ["/settings/members", mocks.navigate],
}));
vi.mock("@/lib/csrf", () => ({
  getCsrfToken: async () => "test-csrf",
  clearCsrfToken: vi.fn(),
}));
vi.mock("@/lib/protected-fetch", () => ({
  protectedFetch: (path: string, { method, body }: RequestInit) => {
    if (method === "GET") return mocks.read(method, path);
    return typeof body === "string" ? mocks.write(method, path, JSON.parse(body)) : mocks.write(method, path);
  },
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: [] }) }));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({ data: { categories: [], groups: [] } }) }));

const VIEW: SavedViewResponse = {
  id: "44444444-4444-4444-8444-444444444444",
  name: "Weekly groceries",
  restricted: false,
  filter: { type: "expense" },
  createdBy: "11111111-1111-4111-8111-111111111111",
  createdAt: "2026-11-17T00:00:00.000Z",
  updatedAt: "2026-11-17T00:00:00.000Z",
  version: 3,
};
const RECOVERED_VIEW = { ...VIEW, name: "Groceries this month", version: 4 };

function json(data: SavedViewResponse | SavedViewResponse[], status = 200) {
  return new Response(JSON.stringify({ success: true, data }), { status });
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((complete) => { resolve = complete; });
  return { promise, resolve };
}

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchOnReconnect: false }, mutations: { retry: false } },
  });
  const card = (canManage: boolean) => (
    <QueryClientProvider client={client}><SharedViewsCard canManage={canManage} /></QueryClientProvider>
  );
  const rendered = render(card(true));
  return { client, setPermission: (canManage: boolean) => rendered.rerender(card(canManage)) };
}

const changeOnline = (online: boolean) => act(() => { onlineManager.setOnline(online); });

function expectNoRows() {
  expect(screen.queryByRole("list", { name: "Shared views" })).not.toBeInTheDocument();
  expect(screen.queryByText(/No shared views yet/)).not.toBeInTheDocument();
}

let wasOnline: boolean;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  changeOnline(true);
  mocks.read.mockReset().mockImplementation(async () => json([VIEW]));
  mocks.write.mockReset();
  mocks.navigate.mockReset();
});

afterEach(() => {
  cleanup();
  changeOnline(wasOnline);
});

describe("Shared views read recovery", () => {
  it("waits for a connection on the first read and only shows empty after a successful GET", async () => {
    const read = deferredResponse();
    mocks.read.mockReturnValueOnce(read.promise);
    changeOnline(false);
    const { client } = mount();

    await waitFor(() => expect(client.getQueryState(savedViewsKey)?.fetchStatus).toBe("paused"));
    expect(screen.getByRole("status")).toHaveTextContent(/Connect to the internet to load shared views/);
    expect(screen.getByRole("button", { name: "New view" })).toBeDisabled();
    expectNoRows();
    expect(mocks.read).not.toHaveBeenCalled();

    changeOnline(true);
    await waitFor(() => expect(mocks.read).toHaveBeenCalledExactlyOnceWith("GET", SAVED_VIEWS_PATH));
    expectNoRows();
    await act(async () => { read.resolve(json([])); });
    expect(await screen.findByText(/No shared views yet/)).toBeInTheDocument();
  });

  it.each([false, true])("withholds a failed refresh with cached rows=%s and retries once after reconnection", async (hasRows) => {
    const cached = hasRows ? [VIEW] : [];
    const retry = deferredResponse();
    mocks.read.mockResolvedValueOnce(json(cached))
      .mockRejectedValueOnce(new Error("Refresh failed"))
      .mockReturnValueOnce(retry.promise);
    const { client } = mount();

    if (hasRows) await screen.findByRole("button", { name: "Apply Weekly groceries" });
    else await screen.findByText(/No shared views yet/);
    await act(async () => { await client.invalidateQueries({ queryKey: savedViewsKey }); });
    expect(await screen.findByRole("alert")).toHaveTextContent("Shared views could not be loaded.");
    expect(client.getQueryData(savedViewsKey)).toEqual(cached);
    expectNoRows();

    changeOnline(false);
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    changeOnline(true);
    const retryButton = screen.getByRole("button", { name: "Retry" });
    expect(retryButton).toBeEnabled();
    act(() => { fireEvent.click(retryButton); fireEvent.click(retryButton); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled());
    expect(mocks.read).toHaveBeenCalledTimes(3);
    expectNoRows();

    await act(async () => { retry.resolve(json([RECOVERED_VIEW])); });
    expect(await screen.findByRole("button", { name: "Apply Groceries this month" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Apply Weekly groceries" })).not.toBeInTheDocument();
  });

  it("withholds cached filters until a paused refresh completes after reconnection", async () => {
    const read = deferredResponse();
    mocks.read.mockResolvedValueOnce(json([VIEW])).mockReturnValueOnce(read.promise);
    const { client } = mount();
    await screen.findByRole("button", { name: "Apply Weekly groceries" });

    changeOnline(false);
    act(() => { void client.invalidateQueries({ queryKey: savedViewsKey }); });
    await waitFor(() => expect(client.getQueryState(savedViewsKey)?.fetchStatus).toBe("paused"));
    expect(client.getQueryData(savedViewsKey)).toEqual([VIEW]);
    expect(screen.getByRole("status")).toHaveTextContent(/Connect to the internet to load shared views/);
    expectNoRows();

    changeOnline(true);
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(2));
    expectNoRows();
    await act(async () => { read.resolve(json([RECOVERED_VIEW])); });
    expect(await screen.findByRole("button", { name: "Apply Groceries this month" })).toBeEnabled();
  });
});

describe("Shared views write recovery", () => {
  it("lets a manager open a new draft during the online first read and never queues offline form submission", async () => {
    const initial = deferredResponse();
    const saved = { ...VIEW, name: "My draft", filter: {}, version: 1 };
    mocks.read.mockReturnValueOnce(initial.promise).mockResolvedValueOnce(json([saved]));
    mocks.write.mockResolvedValueOnce(json(saved, 201));
    const { client } = mount();
    await waitFor(() => expect(mocks.read).toHaveBeenCalledTimes(1));
    const create = screen.getByRole("button", { name: "New view" });
    expect(create).toBeEnabled();
    fireEvent.click(create);

    const modal = await screen.findByRole("dialog", { name: "New shared view" });
    const dialog = within(modal);
    const name = dialog.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "My draft" } });
    changeOnline(false);
    expect(dialog.getByRole("status")).toHaveTextContent(/Connect to the internet to save/);
    expect(dialog.getByRole("button", { name: "Save view" })).toBeDisabled();
    const form = modal.querySelector("form");
    if (!form) throw new Error("The shared view form was missing");
    fireEvent.submit(form);
    expect(client.getMutationCache().getAll()).toHaveLength(0);

    changeOnline(true);
    expect(name).toHaveValue("My draft");
    expect(mocks.write).not.toHaveBeenCalled();
    fireEvent.click(dialog.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
      "POST", SAVED_VIEWS_PATH, { name: "My draft", filter: {} },
    ));
    expect(await screen.findByRole("button", { name: "Apply My draft" })).toBeEnabled();
    await act(async () => { initial.resolve(json([])); });
    expect(client.getQueryData(savedViewsKey)).toEqual([saved]);
    expect(screen.getByRole("button", { name: "Apply My draft" })).toBeEnabled();
  });

  it("keeps an edit draft while its list read fails, and restores save after a fresh read", async () => {
    mocks.read.mockResolvedValueOnce(json([VIEW])).mockRejectedValueOnce(new Error("Refresh failed"));
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Weekly groceries" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit shared view" }));
    const name = dialog.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Keep my edit" } });

    await act(async () => { await client.invalidateQueries({ queryKey: savedViewsKey }); });
    const retry = await dialog.findByRole("button", { name: "Retry loading shared views" });
    expect(dialog.getByRole("status")).toHaveTextContent(/Reload shared views before saving/);
    expect(dialog.getByRole("button", { name: "Save view" })).toBeDisabled();
    expect(name).toHaveValue("Keep my edit");
    expect(mocks.write).not.toHaveBeenCalled();

    fireEvent.click(retry);
    await waitFor(() => expect(dialog.getByRole("button", { name: "Save view" })).toBeEnabled());
    expect(name).toHaveValue("Keep my edit");
  });

  it("keeps a create draft when the acknowledgement names a different view and refreshes the list", async () => {
    const other = { ...VIEW, name: "Different draft", filter: {}, version: 1 };
    mocks.write.mockResolvedValueOnce(json(other, 201));
    mocks.read.mockResolvedValueOnce(json([VIEW])).mockResolvedValueOnce(json([RECOVERED_VIEW]));
    const { client } = mount();
    await screen.findByRole("button", { name: "Apply Weekly groceries" });
    fireEvent.click(screen.getByRole("button", { name: "New view" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New shared view" }));
    const name = dialog.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "My draft" } });
    fireEvent.click(dialog.getByRole("button", { name: "Save view" }));

    expect(await dialog.findByRole("alert")).toHaveTextContent(/save could not be confirmed/i);
    expect(name).toHaveValue("My draft");
    expect(await dialog.findByRole("button", { name: "Save view" })).toBeEnabled();
    expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
      "POST", SAVED_VIEWS_PATH, { name: "My draft", filter: {} },
    );
    expect(mocks.read).toHaveBeenCalledTimes(2);
    expect(client.getQueryData(savedViewsKey)).toEqual([RECOVERED_VIEW]);

    fireEvent.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("button", { name: "Apply Groceries this month" })).toBeEnabled();
    expect(screen.queryByRole("button", { name: "Apply Different draft" })).not.toBeInTheDocument();
  });

  it("discards an edit on permission loss and does not reopen it on upgrade", async () => {
    const { client, setPermission } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Weekly groceries" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit shared view" }));
    fireEvent.change(dialog.getByLabelText("Name"), { target: { value: "Retired draft" } });

    setPermission(false);
    expect(await screen.findByRole("button", { name: "Apply Weekly groceries" })).toBeEnabled();
    setPermission(true);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(client.getMutationCache().getAll()).toHaveLength(0);

    fireEvent.click(await screen.findByRole("button", { name: "Edit Weekly groceries" }));
    const reopened = within(await screen.findByRole("dialog", { name: "Edit shared view" }));
    expect(reopened.getByLabelText("Name")).toHaveValue(VIEW.name);
  });

  it.each(["connection", "permission"] as const)("retires a delete confirmation after losing %s", async (loss) => {
    const { client, setPermission } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Weekly groceries" }));
    const confirm = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete view" });

    if (loss === "connection") {
      act(() => {
        onlineManager.setOnline(false);
        fireEvent.click(confirm);
        onlineManager.setOnline(true);
      });
    } else {
      setPermission(false);
      setPermission(true);
    }

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(mocks.write).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Weekly groceries" }));
    expect(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete view" })).toBeEnabled();
  });

  it("blocks stale row controls as soon as an exact list refresh starts", async () => {
    const refresh = deferredResponse();
    mocks.read.mockResolvedValueOnce(json([VIEW])).mockReturnValueOnce(refresh.promise);
    const { client } = mount();
    const apply = await screen.findByRole("button", { name: "Apply Weekly groceries" });
    const edit = screen.getByRole("button", { name: "Edit Weekly groceries" });
    const remove = screen.getByRole("button", { name: "Delete Weekly groceries" });

    act(() => {
      void client.invalidateQueries({ queryKey: savedViewsKey, exact: true });
      expect(client.getQueryState(savedViewsKey)?.fetchStatus).toBe("fetching");
      expect(apply).toBeEnabled();
      expect(edit).toBeEnabled();
      expect(remove).toBeEnabled();
      fireEvent.click(apply);
      fireEvent.click(edit);
      fireEvent.click(remove);
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    await act(async () => { refresh.resolve(json([RECOVERED_VIEW])); });
    expect(await screen.findByRole("button", { name: "Apply Groceries this month" })).toBeEnabled();
  });

  it("rejects same-tick apply and edit of a newly restricted view and still lets a manager delete it", async () => {
    const restricted = { ...VIEW, restricted: true, filter: {} };
    const { client } = mount();
    const apply = await screen.findByRole("button", { name: "Apply Weekly groceries" });
    const edit = screen.getByRole("button", { name: "Edit Weekly groceries" });
    const remove = screen.getByRole("button", { name: "Delete Weekly groceries" });

    act(() => {
      client.setQueryData(savedViewsKey, [restricted]);
      expect(apply).toBeEnabled();
      expect(edit).toBeEnabled();
      fireEvent.click(apply);
      fireEvent.click(edit);
    });
    expect(mocks.navigate).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(apply).toBeDisabled());
    fireEvent.click(remove);
    const dialog = within(await screen.findByRole("alertdialog"));
    const confirm = dialog.getByRole("button", { name: "Delete view" });
    expect(confirm).toBeEnabled();
    mocks.write.mockResolvedValueOnce(new Response(null, { status: 204 }));
    mocks.read.mockResolvedValueOnce(json([]));
    fireEvent.click(confirm);
    await waitFor(() => expect(mocks.write).toHaveBeenCalledExactlyOnceWith(
      "DELETE", `${SAVED_VIEWS_PATH}/${VIEW.id}?version=${VIEW.version}`,
    ));
    expect(await screen.findByText(/No shared views yet/)).toBeInTheDocument();
  });

  it("checks live visibility again when an existing edit is submitted", async () => {
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Edit Weekly groceries" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Edit shared view" }));
    const name = dialog.getByLabelText("Name");
    fireEvent.change(name, { target: { value: "Keep this edit" } });
    const save = dialog.getByRole("button", { name: "Save view" });

    act(() => {
      client.setQueryData(savedViewsKey, [{ ...VIEW, restricted: true, filter: {} }]);
      expect(save).toBeEnabled();
      fireEvent.click(save);
    });
    expect(await dialog.findByText("This view is no longer available to edit.")).toBeInTheDocument();
    expect(save).toBeDisabled();
    expect(name).toHaveValue("Keep this edit");
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("checks the live version again when a delete is confirmed", async () => {
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Weekly groceries" }));
    const dialog = within(await screen.findByRole("alertdialog"));
    const confirm = dialog.getByRole("button", { name: "Delete view" });

    act(() => {
      client.setQueryData(savedViewsKey, [RECOVERED_VIEW]);
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);
    });
    expect(await dialog.findByText("This view changed. Reopen the confirmation to review it.")).toBeInTheDocument();
    expect(confirm).toBeDisabled();
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(mocks.write).not.toHaveBeenCalled();
  });

  it("does not reopen a pending delete after reconnection", async () => {
    const pendingDelete = deferredResponse();
    mocks.write.mockReturnValueOnce(pendingDelete.promise);
    const { client } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Delete Weekly groceries" }));
    const first = within(await screen.findByRole("alertdialog"));
    const pendingConfirm = first.getByRole("button", { name: "Delete view" });
    fireEvent.click(pendingConfirm);
    await waitFor(() => expect(mocks.write).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(pendingConfirm).toBeDisabled());

    changeOnline(false);
    changeOnline(true);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    fireEvent.click(await screen.findByRole("button", { name: "Delete Weekly groceries" }));
    const replacement = within(await screen.findByRole("alertdialog"));
    expect(replacement.getByRole("button", { name: "Delete view" })).toBeDisabled();

    mocks.read.mockResolvedValueOnce(json([]));
    await act(async () => { pendingDelete.resolve(new Response(null, { status: 204 })); });
    expect(await replacement.findByText("This view is no longer available.")).toBeInTheDocument();
    expect(replacement.getByRole("button", { name: "Delete view" })).toBeDisabled();
    expect(client.getMutationCache().getAll()).toHaveLength(1);
    expect(mocks.write).toHaveBeenCalledTimes(1);
  });
});
