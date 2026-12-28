/** @vitest-environment jsdom */
import { QueryClient, QueryClientProvider, onlineManager } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { FilterPresetSelector } from "../components/FilterPresetSelector";
import { filterPresetKeys, useDefaultFilterPreset, useFilterPresets, type FilterPreset } from "../hooks/useFilterPresets";
import { defaultFilters } from "../types";

const feedback = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: feedback }));
vi.mock("@/hooks/use-settings", () => ({ useProfile: () => ({ data: { id: "owner" } }) }));

const listUrl = "/api/filter-presets?context=transactions";
const defaultUrl = "/api/filter-presets/default/transactions";
const listKey = filterPresetKeys.list("transactions");
const ownPreset: FilterPreset = {
  id: "owned", userId: "owner", householdId: "household", context: "transactions",
  name: "Groceries", filters: { search: "food" }, isShared: false, isDefault: false,
  createdAt: "2026-11-01T12:00:00Z", updatedAt: "2026-11-01T12:00:00Z",
};
const sharedPreset = { ...ownPreset, id: "shared", userId: "peer", name: "Shared view", isShared: true };
const ok = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
const unavailable = (status = 503) => Response.json(
  { success: false, error: { message: "internal preset error" } }, { status },
);

function SharedPresetConsumer() {
  const { data } = useFilterPresets("transactions");
  useDefaultFilterPreset("transactions");
  return <output data-testid="available-preset-names">{data?.map(preset => preset.name).join(", ")}</output>;
}

function mount(
  list: () => Response | Promise<Response>,
  write: (method: string, body: unknown) => Response | Promise<Response> = () => unavailable(),
  token: () => Response | Promise<Response> = () => Response.json({ csrfToken: "test" }),
) {
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/api/csrf-token") return token();
    if (path === listUrl && method === "GET") return list();
    if (path === defaultUrl && method === "GET") return ok(null);
    if (path.startsWith("/api/filter-presets") && method !== "GET") {
      return write(method, init?.body ? JSON.parse(String(init.body)) : undefined);
    }
    throw new Error(`Unexpected preset fixture fetch: ${method} ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const apply = vi.fn();
  const user = userEvent.setup();
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <FilterPresetSelector context="transactions" currentFilters={defaultFilters} onSelectPreset={apply} />
      <SharedPresetConsumer />
    </QueryClientProvider>,
  );
  const open = () => user.click(screen.getByRole("button", { name: "Filter presets" }));
  const writes = () => fetcher.mock.calls.filter(([, init]) => (init?.method ?? "GET") !== "GET");
  const defaultReads = () => fetcher.mock.calls.filter(([url]) => url === defaultUrl).length;
  return { client, apply, open, user, writes, defaultReads, unmount };
}

beforeEach(() => {
  activateOperationLifetime(createOperationLifetime({ subject: "owner", household: "household" }));
  clearCsrfToken();
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  onlineManager.setOnline(true);
  vi.unstubAllGlobals();
});

it("keeps an open preset menu mounted and read-only until a routine refresh succeeds", async () => {
  const pending = Promise.withResolvers<Response>();
  const list = vi.fn((): Response | Promise<Response> => pending.promise)
    .mockImplementationOnce(() => ok([ownPreset]));
  const { client, apply, open, user, writes } = mount(list);
  const available = screen.getByTestId("available-preset-names");
  await waitFor(() => expect(available).toHaveTextContent("Groceries"));
  await open();
  const menu = screen.getByRole("menu");
  const oldPreset = within(menu).getByRole("menuitem", { name: "Groceries" });
  const save = within(menu).getByRole("menuitem", { name: "Save current filters" });
  const manage = within(menu).getByRole("menuitem", { name: "Manage presets" });
  await user.keyboard("{Home}");
  await waitFor(() => expect(oldPreset).toHaveFocus());

  act(() => { void client.refetchQueries({ queryKey: listKey, exact: true }); });
  expect(await within(menu).findByText("Refreshing saved presets…")).toBeVisible();
  expect(within(menu).getByRole("menuitem", { name: "Groceries" })).toBe(oldPreset);
  expect(within(menu).getByRole("menuitem", { name: "Save current filters" })).toBe(save);
  expect(within(menu).getByRole("menuitem", { name: "Manage presets" })).toBe(manage);
  for (const item of [oldPreset, save, manage]) {
    expect(item).toHaveAttribute("aria-disabled", "true");
    fireEvent.keyDown(item, { key: "Enter" });
    fireEvent.click(item);
  }
  expect(available).toBeEmptyDOMElement();
  expect(apply).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(writes()).toEqual([]);

  pending.resolve(ok([{ ...ownPreset, id: "updated", name: "Weekend shopping", filters: { search: "weekend" } }]));
  const freshPreset = await within(menu).findByRole("menuitem", { name: "Weekend shopping" });
  expect(oldPreset).not.toBeInTheDocument();
  expect(freshPreset).not.toHaveAttribute("aria-disabled", "true");
  expect(save).not.toHaveAttribute("aria-disabled", "true");
  expect(manage).not.toHaveAttribute("aria-disabled", "true");
  expect(within(menu).queryByText("Refreshing saved presets…")).not.toBeInTheDocument();
  await user.click(freshPreset);
  expect(apply).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ search: "weekend" }));
  expect(writes()).toEqual([]);
});

it.each(["cold", "warm"])("withholds unconfirmed presets after a %s failure and retries the list only", async (start) => {
  const list = vi.fn(() => ok([]));
  if (start === "warm") list.mockImplementationOnce(() => ok([ownPreset]));
  list.mockImplementationOnce(unavailable);
  const { client, apply, defaultReads, open, user, writes } = mount(list);
  const directlyAvailable = screen.getByTestId("available-preset-names");
  if (start === "warm") {
    await waitFor(() => expect(directlyAvailable).toHaveTextContent("Groceries"));
    await open();
    const stale = screen.getByRole("menuitem", { name: "Groceries" });
    await act(async () => {
      const refresh = client.refetchQueries({ queryKey: listKey, exact: true });
      fireEvent.click(stale);
      await refresh;
    });
    expect(apply).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(client.getQueryState(listKey)?.status).toBe("error"));
    await open();
  }

  expect(await screen.findByText("Saved presets could not be loaded.")).toBeVisible();
  expect(directlyAvailable).toBeEmptyDOMElement();
  expect(screen.queryByText("No saved presets")).not.toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Groceries" })).not.toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Manage presets" })).not.toBeInTheDocument();
  expect(screen.queryByRole("menuitem", { name: "Save current filters" })).not.toBeInTheDocument();
  expect(screen.queryByText("internal preset error")).not.toBeInTheDocument();

  const previousReads = list.mock.calls.length;
  await user.click(screen.getByRole("menuitem", { name: "Retry saved presets" }));
  expect(await screen.findByText("No saved presets")).toBeVisible();
  expect(screen.getByRole("menuitem", { name: "Save current filters" })).toBeEnabled();
  expect(list).toHaveBeenCalledTimes(previousReads + 1);
  expect(defaultReads()).toBe(1);
  expect(writes()).toEqual([]);
});

it("shows the initial offline pause, then keeps an offline save out of the mutation queue", async () => {
  onlineManager.setOnline(false);
  const list = vi.fn(() => ok([ownPreset]));
  const write = vi.fn((_method: string, body: unknown) => ok({ ...ownPreset, ...(body as object) }, 201));
  const { client, open, user, writes } = mount(list, write);
  await open();
  expect(await screen.findByText("Connect to the internet to load saved presets.")).toBeVisible();
  expect(screen.queryByText("No saved presets")).not.toBeInTheDocument();
  expect(list).not.toHaveBeenCalled();

  act(() => onlineManager.setOnline(true));
  await user.click(await screen.findByRole("menuitem", { name: "Save current filters" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Save Filter Preset" }));
  await user.type(dialog.getByLabelText("Preset Name"), "New filters");
  const submit = dialog.getByRole("button", { name: "Save Preset" });
  const form = submit.closest("form")!;
  act(() => {
    onlineManager.setOnline(false);
    fireEvent.submit(form);
    void client.invalidateQueries({ queryKey: listKey, exact: true });
  });
  expect(await dialog.findByText("Connect to the internet to load saved presets.")).toBeVisible();
  await waitFor(() => expect(client.getQueryState(listKey)?.fetchStatus).toBe("paused"));
  expect(submit).toBeDisabled();
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(writes()).toEqual([]);

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(dialog.getByRole("button", { name: "Save Preset" })).toBeEnabled());
  expect(writes()).toEqual([]);
  expect(dialog.getByLabelText("Preset Name")).toHaveValue("New filters");
  await user.click(dialog.getByRole("button", { name: "Save Preset" }));
  await waitFor(() => expect(feedback.success).toHaveBeenCalledWith('Saved preset "New filters"'));
  expect(writes()).toHaveLength(1);
});

it("blocks a delete delayed on CSRF across a disconnect and requires another click", async () => {
  const heldToken = Promise.withResolvers<Response>();
  const token = vi.fn(() => heldToken.promise);
  const { open, user, writes } = mount(
    () => ok([ownPreset, sharedPreset]),
    () => new Response(null, { status: 204 }),
    token,
  );
  await waitFor(() => expect(screen.getByTestId("available-preset-names")).toHaveTextContent("Groceries"));
  await open();
  await user.click(screen.getByRole("menuitem", { name: "Manage presets" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Manage Filter Presets" }));
  expect(dialog.queryByRole("button", { name: "Delete preset Shared view" })).not.toBeInTheDocument();
  await user.click(dialog.getByRole("button", { name: "Delete preset Groceries" }));
  await waitFor(() => expect(token).toHaveBeenCalledTimes(1));
  act(() => onlineManager.setOnline(false));
  act(() => onlineManager.setOnline(true));
  heldToken.resolve(Response.json({ csrfToken: "test" }));
  await waitFor(() => expect(dialog.getByRole("button", { name: "Delete preset Groceries" })).toBeEnabled());
  expect(writes()).toEqual([]);
  expect(feedback.success).not.toHaveBeenCalled();

  await user.click(dialog.getByRole("button", { name: "Delete preset Groceries" }));
  await waitFor(() => expect(feedback.success).toHaveBeenCalledWith('Deleted preset "Groceries"'));
  expect(writes()).toHaveLength(1);
});

it.each(["save", "delete"])("retires a %s waiting on CSRF when the page unmounts", async (action) => {
  const heldToken = Promise.withResolvers<Response>();
  const token = vi.fn(() => heldToken.promise);
  const { client, open, user, writes, unmount } = mount(() => ok([ownPreset]), undefined, token);
  await waitFor(() => expect(screen.getByTestId("available-preset-names")).toHaveTextContent("Groceries"));
  await open();
  if (action === "save") {
    await user.click(screen.getByRole("menuitem", { name: "Save current filters" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Save Filter Preset" }));
    await user.type(dialog.getByLabelText("Preset Name"), "New filters");
    await user.click(dialog.getByRole("button", { name: "Save Preset" }));
  } else {
    await user.click(screen.getByRole("menuitem", { name: "Manage presets" }));
    const dialog = within(await screen.findByRole("dialog", { name: "Manage Filter Presets" }));
    await user.click(dialog.getByRole("button", { name: "Delete preset Groceries" }));
  }
  await waitFor(() => expect(token).toHaveBeenCalledTimes(1));
  if (action === "save") {
    const dialog = within(screen.getByRole("dialog", { name: "Save Filter Preset" }));
    expect(dialog.getByLabelText("Preset Name")).toBeDisabled();
    expect(dialog.getByRole("checkbox", { name: "Set as default preset" })).toBeDisabled();
    expect(dialog.getByRole("checkbox", { name: "Share with household members" })).toBeDisabled();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();
  }
  unmount();
  heldToken.resolve(Response.json({ csrfToken: "test" }));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(writes()).toEqual([]);
  expect(feedback.success).not.toHaveBeenCalled();
  expect(feedback.error).not.toHaveBeenCalled();
});

const acknowledgementCases = ["unconfirmed", "lost", "server error", "HTTP 408", "invalid JSON", "retired"] as const;

it.each(acknowledgementCases)("handles a %s save acknowledgement", async (mode) => {
  const heldWrite = Promise.withResolvers<Response>();
  const list = vi.fn(() => ok([ownPreset]));
  const { defaultReads, open, user, writes } = mount(list, () => heldWrite.promise);
  await waitFor(() => expect(screen.getByTestId("available-preset-names")).toHaveTextContent("Groceries"));
  await open();
  await user.click(screen.getByRole("menuitem", { name: "Save current filters" }));
  const dialog = within(await screen.findByRole("dialog", { name: "Save Filter Preset" }));
  await user.type(dialog.getByLabelText("Preset Name"), "New filters");
  await user.click(dialog.getByRole("button", { name: "Save Preset" }));
  await waitFor(() => expect(writes()).toHaveLength(1));
  const [, init] = writes()[0];
  expect(new Headers(init?.headers).get("x-capital-subject")).toBe("owner");
  expect(new Headers(init?.headers).get("x-capital-household")).toBe("household");

  if (mode === "retired") activateOperationLifetime(createOperationLifetime({ subject: "new", household: "other" }));
  if (mode === "lost") heldWrite.reject(new TypeError("Network error"));
  else if (mode === "server error") heldWrite.resolve(unavailable());
  else if (mode === "HTTP 408") heldWrite.resolve(unavailable(408));
  else if (mode === "invalid JSON") heldWrite.resolve(new Response("invalid JSON", { status: 201 }));
  else heldWrite.resolve(ok({ ...ownPreset, name: mode === "retired" ? "New filters" : "wrong preset" }, 201));
  if (mode !== "retired") {
    await waitFor(() => expect(feedback.error).toHaveBeenCalledWith(
      "Could not confirm the save. Check saved presets before trying again.",
    ));
    expect(dialog.getByLabelText("Preset Name")).toHaveValue("New filters");
    await waitFor(() => {
      expect(list).toHaveBeenCalledTimes(2);
      expect(defaultReads()).toBe(2);
    });
    expect(writes()).toHaveLength(1);
  } else {
    await waitFor(() => expect(dialog.queryByRole("button", { name: "Saving..." })).not.toBeInTheDocument());
    expect(feedback.error).not.toHaveBeenCalled();
    expect(list).toHaveBeenCalledTimes(1);
    expect(defaultReads()).toBe(1);
  }
  expect(feedback.success).not.toHaveBeenCalled();
});
