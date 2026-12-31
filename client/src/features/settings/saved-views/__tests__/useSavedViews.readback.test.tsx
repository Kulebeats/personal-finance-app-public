import type { PropsWithChildren } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SavedViewResponse } from "@shared/saved-views";
import { HouseholdActionOfflineError } from "@/hooks/household-action-online";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { SAVED_VIEWS_PATH, savedViewsKey, useDeleteSavedView, useSavedViews, useSaveSavedView } from "../useSavedViews";

const view: SavedViewResponse = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Groceries",
  filter: { type: "expense" },
  restricted: false,
  createdBy: "22222222-2222-4222-8222-222222222222",
  createdAt: "2026-11-17T00:00:00.000Z",
  updatedAt: "2026-11-17T00:00:00.000Z",
  version: 1,
};
const restrictedView: SavedViewResponse = {
  ...view, id: "33333333-3333-4333-8333-333333333333", name: "Restricted view",
  restricted: true, createdBy: null, filter: { type: "income" },
};
const updatedView: SavedViewResponse = { ...view, name: "Weekly groceries", version: 2 };
const createInput = { mode: "create", input: { name: view.name, filter: view.filter } } as const;
const createWithAccount = {
  ...createInput, input: { ...createInput.input, filter: { ...view.filter, accountId: restrictedView.id } },
};
const updateInput = { mode: "update", id: view.id, input: { name: updatedView.name, version: view.version } } as const;
const updateFilterInput = { ...updateInput, input: { ...updateInput.input, filter: view.filter } };
const savedViewPath = `${SAVED_VIEWS_PATH}/${view.id}`;
const deletePath = `${savedViewPath}?version=${view.version}`;
const operationContext = { subject: "saved-view-subject", household: "saved-view-household" };
const operationHeaders = {
  "X-Capital-Subject": operationContext.subject,
  "X-Capital-Household": operationContext.household,
};

function envelope(data: unknown, status = 200) {
  return Response.json({ success: true, data }, { status });
}

function arrange() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const read = vi.fn<(init: RequestInit) => Promise<Response>>().mockImplementation(async () => envelope([]));
  const write = vi.fn<(path: string, init: RequestInit) => Promise<Response>>()
    .mockImplementation(async () => envelope(view, 201));
  const csrf = vi.fn<() => Promise<Response>>().mockImplementation(async () => Response.json({ csrfToken: "test-csrf" }));
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init: RequestInit = {}) => {
    const path = String(input);
    if (path === "/api/csrf-token") return csrf();
    if (path === SAVED_VIEWS_PATH && init.method === "GET") return read(init);
    if (path === SAVED_VIEWS_PATH || path === savedViewPath || path === deletePath) return write(path, init);
    throw new Error(`Unexpected request to ${path}`);
  });
  const mount = () => renderHook(() => ({ list: useSavedViews(), save: useSaveSavedView(), remove: useDeleteSavedView() }), {
    wrapper: ({ children }: PropsWithChildren) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>,
  }).result;
  return { mount, read, write, csrf, queryClient };
}

beforeEach(() => {
  onlineManager.setOnline(true);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(operationContext));
});

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("saved-view list readback", () => {
  it.each([
    { method: "POST", path: SAVED_VIEWS_PATH, previous: [], next: [view], outcome: "confirmed" },
    { method: "POST", path: SAVED_VIEWS_PATH, previous: [], next: [view], outcome: "lost" },
    { method: "PUT", path: savedViewPath, previous: [view], next: [updatedView], outcome: "confirmed" },
    { method: "PUT", path: savedViewPath, previous: [view], next: [updatedView], outcome: "unconfirmed" },
    { method: "DELETE", path: deletePath, previous: [view], next: [], outcome: "lost" },
    { method: "DELETE", path: deletePath, previous: [view], next: [], outcome: "confirmed" },
  ])("replaces a cold in-flight GET after $method with a $outcome reply", async ({ method, path, previous, next, outcome }) => {
    const old = Promise.withResolvers<Response>();
    const { mount, read, write, queryClient } = arrange();
    read.mockReturnValueOnce(old.promise).mockImplementation(async () => envelope(next));
    const replyLost = new TypeError("Connection closed after the write");
    if (outcome === "lost") write.mockRejectedValueOnce(replyLost);
    else if (outcome === "unconfirmed") write.mockResolvedValueOnce(Response.json({ success: false, data: updatedView }));
    else if (method === "PUT") write.mockResolvedValueOnce(envelope(updatedView));
    else if (method === "DELETE") write.mockResolvedValueOnce(new Response(null, { status: 204 }));
    const result = mount();
    await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
    expect(queryClient.getQueryData(savedViewsKey)).toBeUndefined();

    let mutation!: Promise<SavedViewResponse | void>;
    await act(async () => {
      mutation = method === "DELETE" ? result.current.remove.mutateAsync(view)
        : result.current.save.mutateAsync(method === "POST" ? createInput : updateInput);
      void mutation.catch(() => {});
    });

    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    await act(async () => {
      if (outcome === "lost") await expect(mutation).rejects.toBe(replyLost);
      else if (outcome === "unconfirmed") await expect(mutation).rejects.toThrow(/save could not be confirmed/i);
      else await expect(mutation).resolves.toEqual(next[0]);
    });
    await waitFor(() => expect(result.current.list.data).toEqual(next));
    await act(async () => { old.resolve(envelope(previous)); await old.promise; });
    expect(result.current.list.data).toEqual(next);
    expect(queryClient.getQueryData(savedViewsKey)).toEqual(next);
    expect(read).toHaveBeenCalledTimes(2);
    for (const [init] of read.mock.calls) expect(init.headers).toMatchObject(operationHeaders);
    expect(write).toHaveBeenCalledExactlyOnceWith(path, expect.objectContaining({
      method, credentials: "include", headers: expect.objectContaining({ ...operationHeaders, "x-csrf-token": "test-csrf" }),
    }));
    const requestBody = write.mock.calls[0][1].body;
    if (method === "DELETE") expect(requestBody).toBeUndefined();
    else expect(requestBody).toBe(JSON.stringify(method === "POST" ? createInput.input : updateInput.input));
  });

  it.each([
    { defect: "an unrelated create name", request: createInput, reply: { ...view, name: "Something else" } },
    { defect: "an unrelated create filter", request: createInput, reply: { ...view, filter: { type: "income" } } },
    { defect: "an unexpected create version", request: createInput, reply: { ...view, version: 2 } },
    { defect: "restriction without a submitted account", request: createInput, reply: { ...view, restricted: true } },
    { defect: "changed conditions after redaction", request: createWithAccount, reply: { ...view, restricted: true, filter: {} } },
    { defect: "another update ID", request: updateInput, reply: { ...updatedView, id: restrictedView.id } },
    { defect: "a stale update version", request: updateInput, reply: { ...updatedView, version: view.version } },
    { defect: "a skipped update version", request: updateInput, reply: { ...updatedView, version: updatedView.version + 1 } },
    { defect: "an unrelated update name", request: updateInput, reply: { ...updatedView, name: view.name } },
    { defect: "an unrelated update filter", request: updateFilterInput, reply: { ...updatedView, filter: {} } },
  ])("rejects a structurally valid reply with $defect and reads the stored result", async ({ request, reply }) => {
    const { mount, read, write, queryClient } = arrange();
    const create = request.mode === "create";
    const stored = create ? view : updatedView;
    read.mockResolvedValueOnce(envelope(create ? [] : [view])).mockResolvedValueOnce(envelope([stored]));
    write.mockResolvedValueOnce(envelope(reply, create ? 201 : 200));
    const result = mount();
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));

    await act(async () => {
      await expect(result.current.save.mutateAsync(request)).rejects.toThrow(/save could not be confirmed/i);
    });
    await waitFor(() => expect(result.current.save.isError).toBe(true));
    expect(result.current.save.data).toBeUndefined();
    expect(queryClient.getQueryData(savedViewsKey)).toEqual([stored]);
    expect(read).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("matches normalized submitted fields with restricted=%s", async (restricted) => {
    const { mount, read, write } = arrange();
    const accountId = "55555555-5555-4555-8555-555555555555";
    const tagIds = [view.id, restrictedView.id];
    const filter = { tagIds, type: "expense" as const, search: "  Market  ", accountId };
    const normalized = { search: "Market", type: "expense" as const, tagIds };
    const saved = { ...view, restricted, filter: restricted ? normalized : { accountId, ...normalized } };
    const input = { name: `  ${view.name}  `, filter };
    read.mockResolvedValueOnce(envelope([])).mockResolvedValueOnce(envelope([saved]));
    write.mockResolvedValueOnce(envelope(saved, 201));
    const result = mount();
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));

    await act(async () => {
      await expect(result.current.save.mutateAsync({ mode: "create", input })).resolves.toEqual(saved);
    });
    await waitFor(() => expect(result.current.list.data).toEqual([saved]));
    expect(read).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenCalledExactlyOnceWith(SAVED_VIEWS_PATH, expect.objectContaining({
      method: "POST", body: JSON.stringify(input),
    }));
  });

  it.each([
    ["an unsuccessful envelope", { success: false, data: [] }],
    ["non-array data", { success: true, data: {} }],
    ["duplicate IDs", { success: true, data: [view, { ...view, name: "Duplicate" }] }],
    ["a missing ID", { success: true, data: [{ ...view, id: null }] }],
    ["an invalid version", { success: true, data: [{ ...view, version: 0 }] }],
    ["a filter outside the shared schema", { success: true, data: [{ ...view, filter: { owner: "all" } }] }],
    ["an unredacted restricted row", { success: true, data: [{ ...restrictedView, filter: { accountId: view.id } }] }],
  ])("rejects %s and reloads a valid list", async (_case, body) => {
    const { mount, read, queryClient } = arrange();
    read.mockResolvedValueOnce(Response.json(body)).mockImplementation(async () => envelope([view, restrictedView]));
    const result = mount();

    await waitFor(() => expect(result.current.list.isError).toBe(true));
    expect(result.current.list.data).toBeUndefined();
    expect(queryClient.getQueryData(savedViewsKey)).toBeUndefined();
    await act(async () => { await result.current.list.refetch(); });
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    expect(result.current.list.data).toEqual([view, restrictedView]);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not cancel or refresh the list when the write replies after its operation retires", async () => {
    const { mount, read, write, queryClient } = arrange();
    const held = Promise.withResolvers<Response>();
    write.mockReturnValueOnce(held.promise);
    const result = mount();
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    const cancel = vi.spyOn(queryClient, "cancelQueries");
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await act(async () => { result.current.save.mutate(createInput); });
    await waitFor(() => expect(write).toHaveBeenCalledOnce());

    activateOperationLifetime(createOperationLifetime());
    await act(async () => { held.resolve(envelope(view, 201)); await held.promise; });
    await waitFor(() => expect(result.current.save.isError).toBe(true));
    expect(result.current.save.error?.message).toMatch(/session changed/i);
    expect(cancel).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not refresh the old list after the operation changes while cancellation is pending", async () => {
    const { mount, read, write, queryClient } = arrange();
    const result = mount();
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    const cancellation = Promise.withResolvers<void>();
    const cancel = vi.spyOn(queryClient, "cancelQueries").mockReturnValueOnce(cancellation.promise);
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await act(async () => { result.current.save.mutate(createInput); });

    await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
    expect(write).toHaveBeenCalledOnce();
    activateOperationLifetime(createOperationLifetime());
    await act(async () => { cancellation.resolve(); await cancellation.promise; });
    await waitFor(() => expect(result.current.save.isPending).toBe(false));
    expect(invalidate).not.toHaveBeenCalled();
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("rejects offline saves and deletes without replaying on reconnect", async () => {
    const { mount, write, csrf, read } = arrange();
    const result = mount();
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    await act(async () => {
      onlineManager.setOnline(false);
      result.current.save.mutate(createInput);
      result.current.remove.mutate(view);
    });
    await waitFor(() => expect(result.current.save.error).toBeInstanceOf(HouseholdActionOfflineError));
    await waitFor(() => expect(result.current.remove.error).toBeInstanceOf(HouseholdActionOfflineError));
    expect(result.current.save.isPaused).toBe(false);
    expect(result.current.remove.isPaused).toBe(false);
    expect(read).toHaveBeenCalledTimes(1);
    await act(async () => { onlineManager.setOnline(true); });
    expect(write).not.toHaveBeenCalled();
    expect(csrf).not.toHaveBeenCalled();
    await act(async () => { await result.current.save.mutateAsync(createInput); });
    expect(write).toHaveBeenCalledTimes(1);
  });

  it("withdraws an admitted save when connection drops during CSRF preparation", async () => {
    const { mount, write, csrf } = arrange();
    const result = mount();
    await waitFor(() => expect(result.current.list.isSuccess).toBe(true));
    const token = Promise.withResolvers<Response>();
    csrf.mockReturnValueOnce(token.promise);
    let mutation!: Promise<SavedViewResponse>;
    await act(async () => {
      mutation = result.current.save.mutateAsync(createInput);
      void mutation.catch(() => {});
    });
    await waitFor(() => expect(csrf).toHaveBeenCalledTimes(1));
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      token.resolve(Response.json({ csrfToken: "test-csrf" }));
      await expect(mutation).rejects.toBeInstanceOf(HouseholdActionOfflineError);
    });
    expect(write).not.toHaveBeenCalled();
  });
});
