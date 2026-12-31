import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CreateSavedViewInput, SavedViewResponse } from "@shared/saved-views";
import { SharedViewsCard } from "../SharedViewsCard";
import { SAVED_VIEWS_PATH, savedViewsKey } from "../useSavedViews";

const SHARED = "11111111-1111-4111-8111-111111111111";
const PRIVATE = "22222222-2222-4222-8222-222222222222";
const CATEGORY = "33333333-3333-4333-8333-333333333333";

const mocks = vi.hoisted(() => ({ api: vi.fn(), navigate: vi.fn() }));
vi.mock("@/lib/csrf", () => ({
  getCsrfToken: async () => "test-csrf",
  clearCsrfToken: vi.fn(),
}));
vi.mock("@/lib/protected-fetch", () => ({
  protectedFetch: (path: string, { method, body }: RequestInit) => typeof body === "string"
    ? mocks.api(method, path, JSON.parse(body))
    : mocks.api(method, path),
}));
vi.mock("wouter", async (original) => ({
  ...(await original<typeof import("wouter")>()), useLocation: () => ["/settings/members", mocks.navigate],
}));
vi.mock("@/hooks/useAccounts", () => ({
  useAccounts: () => ({ data: [
    { id: SHARED, name: "Family current", isPrivate: false },
    { id: PRIVATE, name: "Alice private savings", isPrivate: true },
  ] }),
}));
vi.mock("@/hooks/useCategories", () => ({
  useCategories: () => ({ data: { categories: [{ id: CATEGORY, name: "Groceries" }], groups: [] } }),
}));

function view(overrides: Partial<SavedViewResponse>): SavedViewResponse {
  return {
    id: "44444444-4444-4444-8444-444444444444", name: "Groceries this month", restricted: false,
    filter: { categoryId: CATEGORY, type: "expense", startDate: "2026-11-01", endDate: "2026-11-30" },
    createdBy: SHARED, createdAt: "2026-11-17T00:00:00.000Z", updatedAt: "2026-11-17T00:00:00.000Z", version: 3,
    ...overrides,
  };
}

const json = (data: unknown, status = 200) => new Response(JSON.stringify({ success: true, data }), { status });
let views: SavedViewResponse[] = [];

function mount(canManage: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><SharedViewsCard canManage={canManage} /></QueryClientProvider>);
  return client;
}

const OLD_ERROR = "The dismissed request failed.";
const CURRENT_ERROR = "The current request needs another attempt.";

function mockPendingWrite() {
  let resolve!: (value: Response) => void;
  let reject!: (error: Error) => void;
  const pending = new Promise<Response>((onResponse, onError) => {
    resolve = onResponse;
    reject = onError;
  });
  const write = vi.fn().mockReturnValueOnce(pending).mockRejectedValue(new Error(CURRENT_ERROR));
  mocks.api.mockImplementation((method: string, ...args: unknown[]) =>
    method === "GET" ? Promise.resolve(json(views)) : write(method, ...args));
  return { write, resolve, reject };
}

async function settleDismissedWrite(
  client: QueryClient,
  request: ReturnType<typeof mockPendingWrite>,
  outcome: "success" | "error",
  response: Response,
  refetchedViews: SavedViewResponse[],
) {
  const [mutation] = client.getMutationCache().getAll();
  expect(mutation?.state.status).toBe("pending");
  expect(client.getQueryData(savedViewsKey)).toEqual(views);
  views = refetchedViews;

  await act(async () => {
    if (outcome === "success") request.resolve(response);
    else request.reject(new Error(OLD_ERROR));
  });
  await waitFor(() => expect(mutation.state.status).toBe(outcome));

  expect(mocks.api.mock.calls.filter(([method, path]) => method === "GET" && path === SAVED_VIEWS_PATH)).toHaveLength(2);
  expect(client.getQueryData(savedViewsKey)).toEqual(refetchedViews);
}

beforeEach(() => {
  mocks.navigate.mockReset();
  mocks.api.mockReset();
  views = [view({}), view({ id: "55555555-5555-4555-8555-555555555555", name: "Hidden account view", restricted: true, filter: {} })];
  mocks.api.mockImplementation(async (method: string, _path: string, input?: CreateSavedViewInput) => {
    if (method === "GET") return json(views);
    if (method === "DELETE") return new Response(null, { status: 204 });
    if (method !== "POST" || !input) throw new Error(`Unexpected ${method} in saved-view fixture`);
    return json(view({ ...input, id: "66666666-6666-4666-8666-666666666666", version: 1 }), 201);
  });
});
afterEach(cleanup);

describe("SharedViewsCard", () => {
  it("explains restricted views and lets a member apply an available view", async () => {
    // The server also returns a restricted view with an empty filter when a stored filter is unreadable.
    views.push(view({
      id: "66666666-6666-4666-8666-666666666666", name: "Legacy expense view", restricted: true, filter: {},
    }));
    mount(false);
    const available = await screen.findByRole("button", { name: "Apply Groceries this month" });

    expect(screen.getByText(/You can't apply a view that uses an account you can't see\./)).toBeInTheDocument();
    for (const name of ["Hidden account view", "Legacy expense view"]) {
      const restricted = screen.getByRole("button", { name: `Apply ${name}` });
      expect(restricted).toBeDisabled();
      expect(restricted.closest("li")).toHaveTextContent("This view can't be applied.");
      fireEvent.click(restricted);
    }
    expect(mocks.navigate).not.toHaveBeenCalled();

    expect(available).toBeEnabled();
    fireEvent.click(available);
    expect(mocks.navigate).toHaveBeenCalledTimes(1);
    expect(mocks.navigate).toHaveBeenCalledWith(
      `/transactions?categoryId=${CATEGORY}&from=2026-11-01&to=2026-11-30&type=expense`,
    );
    expect(screen.queryByRole("button", { name: /new view/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Edit / })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Delete / })).not.toBeInTheDocument();
  });

  it("creates a view from shared accounts only and sends only the chosen conditions", async () => {
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: /new view/i }));
    const dialog = await screen.findByRole("dialog");
    const accountSelect = within(dialog).getByLabelText("Shared account");
    expect(within(accountSelect).queryByText("Alice private savings")).not.toBeInTheDocument();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "  Family spend " } });
    fireEvent.change(accountSelect, { target: { value: SHARED } });
    fireEvent.change(within(dialog).getByLabelText("Type"), { target: { value: "expense" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith("POST", "/api/settings/saved-views", {
      name: "Family spend", filter: { accountId: SHARED, type: "expense" },
    }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("edits with the current version and shows a conflict without closing", async () => {
    mocks.api.mockImplementation(async (method: string) => {
      if (method === "GET") return json(views);
      throw new Error("This saved view was changed by someone else. Reload it and try again.");
    });
    mount(true);
    // A manager who cannot see the view's account cannot edit it (saving would drop the account and widen it).
    expect(await screen.findByRole("button", { name: "Edit Hidden account view" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Edit Groceries this month" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Weekly groceries" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save view" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/changed by someone else/);
    expect(mocks.api).toHaveBeenCalledWith("PUT", "/api/settings/saved-views/44444444-4444-4444-8444-444444444444", {
      name: "Weekly groceries", version: 3,
      filter: { categoryId: CATEGORY, type: "expense", startDate: "2026-11-01", endDate: "2026-11-30" },
    });
  });

  it("deletes after confirmation with the current version", async () => {
    mount(true);
    fireEvent.click(await screen.findByRole("button", { name: "Delete Groceries this month" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete view" }));
    await waitFor(() => expect(mocks.api).toHaveBeenCalledWith(
      "DELETE", "/api/settings/saved-views/44444444-4444-4444-8444-444444444444?version=3",
    ));
  });

  it.each([
    ["create", "success"], ["create", "error"], ["edit", "success"], ["edit", "error"],
  ] as const)("keeps the reopened %s draft when the dismissed request settles with %s", async (mode, outcome) => {
    const request = mockPendingWrite();
    const client = mount(true);
    const original = views[0];
    const create = mode === "create";
    const opener = create ? "New view" : `Edit ${original.name}`;
    const title = create ? "New shared view" : "Edit shared view";
    const method = create ? "POST" : "PUT";
    const path = create ? SAVED_VIEWS_PATH : `${SAVED_VIEWS_PATH}/${original.id}`;
    const input = create ? { filter: {} } : { filter: original.filter, version: original.version };
    await screen.findByRole("button", { name: `Apply ${original.name}` });

    fireEvent.click(screen.getByRole("button", { name: opener }));
    const first = within(await screen.findByRole("dialog", { name: title }));
    fireEvent.change(first.getByLabelText("Name"), { target: { value: "Dismissed draft" } });
    fireEvent.click(first.getByRole("button", { name: "Save view" }));
    await waitFor(() => expect(request.write).toHaveBeenCalledExactlyOnceWith(method, path, {
      ...input, name: "Dismissed draft",
    }));
    expect(await first.findByRole("button", { name: "Saving…" })).toBeDisabled();
    fireEvent.click(first.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    fireEvent.click(screen.getByRole("button", { name: opener }));
    const reopened = within(await screen.findByRole("dialog", { name: title }));
    expect(reopened.getByLabelText("Name")).toHaveValue(create ? "" : original.name);
    fireEvent.change(reopened.getByLabelText("Name"), { target: { value: "Replacement draft" } });
    expect(reopened.getByRole("button", { name: "Saving…" })).toBeDisabled();

    const saved = view({
      id: create ? "66666666-6666-4666-8666-666666666666" : original.id,
      name: "Dismissed draft", version: create ? 1 : original.version + 1, filter: input.filter,
    });
    const refreshed = outcome === "error"
      ? [...views, view({ id: "77777777-7777-4777-8777-777777777777", name: "Another member's view" })]
      : create ? [...views, saved] : [saved, ...views.slice(1)];
    await settleDismissedWrite(client, request, outcome, json(saved, create ? 201 : 200), refreshed);

    const current = within(screen.getByRole("dialog", { name: title }));
    expect(current.getByLabelText("Name")).toHaveValue("Replacement draft");
    expect(current.queryByRole("alert")).not.toBeInTheDocument();
    const save = current.getByRole("button", { name: "Save view" });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    expect(await current.findByRole("alert")).toHaveTextContent(CURRENT_ERROR);
    expect(request.write).toHaveBeenNthCalledWith(2, method, path, { ...input, name: "Replacement draft" });
    expect(current.getByLabelText("Name")).toHaveValue("Replacement draft");
    expect(await current.findByRole("button", { name: "Save view" })).toBeEnabled();
  });

  it.each([
    ["success", "another"], ["error", "the same"], ["success", "the same"],
  ] as const)("handles a dismissed delete settling with %s after confirming %s view", async (outcome, target) => {
    const request = mockPendingWrite();
    const original = views[0];
    const other = view({ id: "88888888-8888-4888-8888-888888888888", name: "Household travel", version: 7 });
    views.push(other);
    const client = mount(true);
    const replacement = target === "another" ? other : original;
    const path = `${SAVED_VIEWS_PATH}/${original.id}?version=${original.version}`;

    fireEvent.click(await screen.findByRole("button", { name: `Delete ${original.name}` }));
    const first = within(await screen.findByRole("alertdialog", { name: `Delete “${original.name}”?` }));
    fireEvent.click(first.getByRole("button", { name: "Delete view" }));
    await waitFor(() => expect(request.write).toHaveBeenCalledExactlyOnceWith("DELETE", path));
    await waitFor(() => expect(first.getByRole("button", { name: "Delete view" })).toBeDisabled());
    fireEvent.click(first.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: `Delete ${replacement.name}` }));
    const title = `Delete “${replacement.name}”?`;
    const reopened = within(await screen.findByRole("alertdialog", { name: title }));
    expect(reopened.queryByRole("alert")).not.toBeInTheDocument();
    expect(reopened.getByRole("button", { name: "Delete view" })).toBeDisabled();

    const refreshed = outcome === "success" ? views.slice(1)
      : [...views, view({ id: "77777777-7777-4777-8777-777777777777", name: "Another member's view" })];
    await settleDismissedWrite(client, request, outcome, new Response(null, { status: 204 }), refreshed);

    const current = within(screen.getByRole("alertdialog", { name: title }));
    expect(current.queryByRole("alert")).not.toBeInTheDocument();
    const confirm = current.getByRole("button", { name: "Delete view" });
    if (outcome === "success" && replacement === original) {
      expect(current.getByText("This view is no longer available.")).toBeInTheDocument();
      expect(confirm).toBeDisabled();
      fireEvent.click(confirm);
      expect(request.write).toHaveBeenCalledExactlyOnceWith("DELETE", path);
      fireEvent.click(current.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
      expect(screen.queryByRole("button", { name: `Delete ${original.name}` })).not.toBeInTheDocument();
      return;
    }

    expect(confirm).toBeEnabled();
    fireEvent.click(confirm);
    expect(await current.findByRole("alert")).toHaveTextContent(CURRENT_ERROR);
    expect(request.write).toHaveBeenNthCalledWith(2, "DELETE", `${SAVED_VIEWS_PATH}/${replacement.id}?version=${replacement.version}`);
    await waitFor(() => expect(current.getByRole("button", { name: "Delete view" })).toBeEnabled());
  });
});
