import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { useUpdateUserPreferences, useUserPreferences } from "../use-settings";
import { personalEnvelope, personalPreferences, personalUserId } from "./personal-preferences-fixture";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const preferencesPath = "/api/settings/user-preferences";
const preferencesFilter = { queryKey: ["userPreferences"], exact: true } as const;
const receiptsOn = { autoCreateFromReceipt: true, requireOcrReview: false } as const;
const calls = vi.fn<(input: RequestInfo | URL, init?: RequestInit) => Promise<Response>>();
const requestsFor = (path: string, method = "GET") =>
  calls.mock.calls.filter(([input, init]) => String(input) === path && (init?.method ?? "GET") === method);
const saves = () => requestsFor(preferencesPath, "PUT");
const reads = () => requestsFor(preferencesPath);
const token = () => Response.json({ csrfToken: "valid-token" });
let wasOnline: boolean;
let client: QueryClient;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime({ subject: personalUserId }));
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  client.setQueryData(preferencesFilter.queryKey, personalPreferences());
  vi.clearAllMocks();
  calls.mockReset();
  vi.stubGlobal("fetch", calls);
});

afterEach(() => {
  cleanup();
  client.clear();
  retireOperationLifetime();
  clearCsrfToken();
  onlineManager.setOnline(wasOnline);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

it.each(["query manager", "browser status"])("refuses an offline receipt grant before admitting a save (%s)", async source => {
  const { result } = renderHook(useUpdateUserPreferences, { wrapper });
  const browser = vi.spyOn(navigator, "onLine", "get").mockReturnValue(true);
  await act(async () => {
    if (source === "query manager") onlineManager.setOnline(false);
    else {
      browser.mockReturnValue(false);
      window.dispatchEvent(new Event("offline"));
    }
    result.current.mutate(receiptsOn);
    await expect(result.current.mutateAsync(receiptsOn)).rejects.toThrow(/internet connection/);
  });
  expect(result.current.online).toBe(false);
  expect(client.isMutating()).toBe(0);
  expect(calls).not.toHaveBeenCalled();
  await act(async () => {
    browser.mockReturnValue(true);
    onlineManager.setOnline(true);
    window.dispatchEvent(new Event("online"));
  });
  expect(result.current.online).toBe(true);
  expect(saves()).toHaveLength(0);
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences());

  calls.mockResolvedValueOnce(token()).mockResolvedValueOnce(Response.json(personalEnvelope(receiptsOn)));
  await act(async () => { await result.current.mutateAsync(receiptsOn); });
  expect(saves()).toHaveLength(1);
  expect(JSON.parse(String(saves()[0]?.[1]?.body))).toEqual(receiptsOn);
  expect(saves()[0]?.[1]?.headers).toMatchObject({ "X-Capital-Subject": personalUserId, "x-csrf-token": "valid-token" });
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences(receiptsOn));
});

it.each([
  { action: "a disconnect during the initial CSRF read", replacement: false, leave: false },
  { action: "a disconnect during CSRF replacement", replacement: true, leave: false },
  { action: "unmounting during the initial CSRF read", replacement: false, leave: true },
])("requires a fresh receipt grant after $action", async ({ replacement, leave }) => {
  const paused = Promise.withResolvers<Response>();
  if (replacement) {
    calls.mockResolvedValueOnce(token())
      .mockResolvedValueOnce(Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 }));
  }
  calls.mockReturnValueOnce(paused.promise);
  const origin = renderHook(useUpdateUserPreferences, { wrapper });
  let save: Promise<unknown>;
  act(() => { save = origin.result.current.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(requestsFor("/api/csrf-token")).toHaveLength(replacement ? 2 : 1));

  if (leave) origin.unmount();
  await act(async () => {
    if (!leave) {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    }
    paused.resolve(token());
    expect(await save).toMatchObject({ message: expect.stringMatching(leave ? /session changed/ : /internet connection/) });
  });
  expect(saves()).toHaveLength(replacement ? 1 : 0);
  expect(reads()).toHaveLength(0);
  expect(toast.success).not.toHaveBeenCalled();
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences());

  const next = leave ? renderHook(useUpdateUserPreferences, { wrapper }) : origin;
  calls.mockResolvedValueOnce(Response.json(personalEnvelope(receiptsOn)));
  await act(async () => { await next.result.current.mutateAsync(receiptsOn); });
  expect(saves()).toHaveLength(replacement ? 2 : 1);
  expect(toast.success).toHaveBeenCalledExactlyOnceWith("Preferences updated successfully");
});

it.each([false, true])("settles the dispatched owner filter and drops the queued grant (reconnect before the reply: %s)", async reconnectEarly => {
  const filterReply = Promise.withResolvers<Response>();
  calls.mockResolvedValueOnce(token()).mockReturnValueOnce(filterReply.promise);
  const owner = renderHook(useUpdateUserPreferences, { wrapper });
  const receipts = renderHook(useUpdateUserPreferences, { wrapper });
  let filter: Promise<unknown>;
  let receipt: Promise<unknown>;
  act(() => { filter = owner.result.current.mutateAsync({ defaultAccountFilter: "shared" }); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  act(() => { receipt = receipts.result.current.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(receipts.result.current.isPaused).toBe(true));
  expect(client.isMutating()).toBe(2);
  expect(saves()).toHaveLength(1);
  owner.unmount();

  await act(async () => {
    onlineManager.setOnline(false);
    if (reconnectEarly) onlineManager.setOnline(true);
    filterReply.resolve(Response.json(personalEnvelope({ defaultAccountFilter: "shared" })));
    await expect(filter).resolves.toEqual(personalPreferences({ defaultAccountFilter: "shared" }));
    if (!reconnectEarly) onlineManager.setOnline(true);
    expect(await receipt).toMatchObject({ message: expect.stringMatching(/internet connection/) });
  });
  expect(saves().map(([, init]) => JSON.parse(String(init?.body)))).toEqual([{ defaultAccountFilter: "shared" }]);
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences({ defaultAccountFilter: "shared" }));
  expect(toast.success).toHaveBeenCalledTimes(1);

  calls.mockResolvedValueOnce(Response.json(personalEnvelope({ ...receiptsOn, defaultAccountFilter: "shared" })));
  await act(async () => { await receipts.result.current.mutateAsync(receiptsOn); });
  expect(saves()).toHaveLength(2);
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences({ ...receiptsOn, defaultAccountFilter: "shared" }));
});

it("cancels a list GET started during the PUT before publishing the acknowledged receipt preference", async () => {
  const putReply = Promise.withResolvers<Response>();
  const oldRead = Promise.withResolvers<Response>();
  calls.mockResolvedValueOnce(token()).mockReturnValueOnce(putReply.promise).mockReturnValueOnce(oldRead.promise);
  const { result } = renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper });
  expect(result.current.query.data).toEqual(personalPreferences());
  let pending!: Promise<unknown>;
  act(() => { pending = result.current.save.mutateAsync(receiptsOn); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  let refresh!: Promise<void>;
  act(() => { refresh = client.refetchQueries(preferencesFilter); });
  await waitFor(() => expect(reads()).toHaveLength(1));
  const signal = reads()[0]?.[1]?.signal;
  expect(signal?.aborted).toBe(false);

  await act(async () => {
    putReply.resolve(Response.json(personalEnvelope(receiptsOn)));
    await expect(pending).resolves.toEqual(personalPreferences(receiptsOn));
  });
  expect(signal?.aborted).toBe(true);
  await act(async () => {
    oldRead.resolve(Response.json(personalEnvelope()));
    await refresh;
  });
  await waitFor(() => expect(result.current.query.data).toEqual(personalPreferences(receiptsOn)));
  expect(reads()).toHaveLength(1);
  expect(toast.success).toHaveBeenCalledTimes(1);
});

it.each([false, true])("respects a later real read of a disjoint owner filter (submitted fields agree: %s)", async agreeing => {
  const putReply = Promise.withResolvers<Response>();
  const recheck = Promise.withResolvers<Response>();
  const updated = { defaultAccountFilter: "mine", ...(agreeing ? receiptsOn : {}) } as const;
  calls.mockResolvedValueOnce(token()).mockReturnValueOnce(putReply.promise)
    .mockResolvedValueOnce(Response.json(personalEnvelope(updated)));
  if (!agreeing) calls.mockReturnValueOnce(recheck.promise);
  const { result } = renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper });
  let pending!: Promise<unknown>;
  act(() => { pending = result.current.save.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  await act(async () => { await client.refetchQueries(preferencesFilter); });
  await waitFor(() => expect(result.current.query.data).toEqual(personalPreferences(updated)));

  await act(async () => {
    putReply.resolve(Response.json(personalEnvelope(receiptsOn)));
    if (agreeing) expect(await pending).toEqual(personalPreferences(updated));
    else expect(await pending).toMatchObject({
      code: "PREFERENCES_UNCONFIRMED", message: expect.stringMatching(/preferences changed while saving/i),
    });
  });
  if (!agreeing) {
    await waitFor(() => expect(reads()).toHaveLength(2));
    await waitFor(() => expect(result.current.query.data).toBeUndefined());
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => { recheck.resolve(Response.json(personalEnvelope(updated))); });
  }
  await waitFor(() => expect(result.current.query.data).toEqual(personalPreferences(updated)));
  expect(saves()).toHaveLength(1);
  expect(reads()).toHaveLength(agreeing ? 1 : 2);
  expect(toast.success).toHaveBeenCalledTimes(agreeing ? 1 : 0);
});

it.each([
  { name: "a lost reply", reply: () => { throw new TypeError("Lost connection"); },
    error: /could not confirm/i, unmount: "during the PUT" },
  { name: "a malformed acknowledgement", reply: () => Response.json({ success: true, data: {} }),
    error: /invalid personal preferences/i, unmount: null },
  { name: "a wrong-subject acknowledgement", reply: () => Response.json(personalEnvelope({
    ...receiptsOn, userId: "22222222-2222-4222-8222-222222222222",
  })), error: /invalid personal preferences/i, unmount: null },
  { name: "a 503 after dispatch", reply: () => Response.json({ error: { message: "Could not save" } }, { status: 503 }),
    error: /could not confirm/i, unmount: "during readback" },
])("withdraws the cached preferences and requires a fresh GET after $name", async ({ reply, error, unmount }) => {
  const putGate = Promise.withResolvers<void>();
  const staleRead = Promise.withResolvers<Response>();
  const recheck = Promise.withResolvers<Response>();
  calls.mockResolvedValueOnce(token()).mockImplementationOnce(async () => { await putGate.promise; return reply(); })
    .mockReturnValueOnce(staleRead.promise).mockReturnValueOnce(recheck.promise);
  const origin = renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper });
  let pending!: Promise<unknown>;
  act(() => { pending = origin.result.current.save.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  if (unmount === "during the PUT") origin.unmount();
  let refresh!: Promise<void>;
  act(() => { refresh = client.refetchQueries(preferencesFilter); });
  await waitFor(() => expect(reads()).toHaveLength(1));
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences());

  await act(async () => {
    putGate.resolve();
    expect(await pending).toMatchObject({ code: "PREFERENCES_UNCONFIRMED", message: expect.stringMatching(error) });
  });
  await waitFor(() => expect(reads()).toHaveLength(2));
  expect(reads()[0]?.[1]?.signal?.aborted).toBe(true);
  expect(client.getQueryData(preferencesFilter.queryKey)).toBeUndefined();
  if (unmount === "during readback") origin.unmount();
  const view = unmount
    ? renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper })
    : origin;
  await act(async () => {
    staleRead.resolve(Response.json(personalEnvelope()));
    await refresh;
    await expect(view.result.current.save.mutateAsync(receiptsOn)).rejects.toThrow(/load the current personal preferences/i);
  });
  await waitFor(() => expect(view.result.current.query.data).toBeUndefined());
  expect(reads()).toHaveLength(2);
  expect(toast.success).not.toHaveBeenCalled();
  expect(saves()).toHaveLength(1);

  await act(async () => { recheck.resolve(Response.json(personalEnvelope(receiptsOn))); });
  await waitFor(() => expect(view.result.current.query.data).toEqual(personalPreferences(receiptsOn)));
  expect(saves()).toHaveLength(1);
  const choice = { defaultAccountFilter: "mine" } as const;
  calls.mockResolvedValueOnce(Response.json(personalEnvelope({ ...receiptsOn, ...choice })));
  await act(async () => { await view.result.current.save.mutateAsync(choice); });
  expect(saves()).toHaveLength(2);
  expect(JSON.parse(String(saves()[1]?.[1]?.body))).toEqual(choice);
});

it("requires a fresh owner filter action even when the earlier unconfirmed save's readback completes quickly", async () => {
  const put = Promise.withResolvers<Response>();
  calls.mockResolvedValueOnce(token()).mockReturnValueOnce(put.promise)
    .mockResolvedValueOnce(Response.json(personalEnvelope(receiptsOn)));
  const receipt = renderHook(useUpdateUserPreferences, { wrapper });
  const owner = renderHook(useUpdateUserPreferences, { wrapper });
  const choice = { defaultAccountFilter: "shared" } as const;
  let first!: Promise<unknown>;
  let queued!: Promise<unknown>;
  act(() => { first = receipt.result.current.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  act(() => { queued = owner.result.current.mutateAsync(choice).catch(error => error); });
  await waitFor(() => expect(owner.result.current.isPaused).toBe(true));
  await act(async () => {
    put.reject(new TypeError("Lost reply"));
    expect(await first).toMatchObject({ code: "PREFERENCES_UNCONFIRMED" });
    expect(await queued).toMatchObject({ message: expect.stringMatching(/load the current personal preferences/i) });
  });
  await waitFor(() => expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences(receiptsOn)));
  expect(saves()).toHaveLength(1);
  expect(reads()).toHaveLength(1);
  expect(toast.success).not.toHaveBeenCalled();

  calls.mockResolvedValueOnce(Response.json(personalEnvelope({ ...receiptsOn, ...choice })));
  await act(async () => { await owner.result.current.mutateAsync(choice); });
  expect(saves()).toHaveLength(2);
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences({ ...receiptsOn, ...choice }));
});

it("withdraws receipt preferences while readback waits for reconnect after the saver leaves", async () => {
  const put = Promise.withResolvers<Response>();
  const recheck = Promise.withResolvers<Response>();
  calls.mockResolvedValueOnce(token()).mockReturnValueOnce(put.promise).mockReturnValueOnce(recheck.promise);
  const origin = renderHook(useUpdateUserPreferences, { wrapper });
  const reader = renderHook(useUserPreferences, { wrapper });
  let pending!: Promise<unknown>;
  act(() => { pending = origin.result.current.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  origin.unmount();
  await act(async () => {
    onlineManager.setOnline(false);
    put.reject(new TypeError("Connection lost"));
    expect(await pending).toMatchObject({ code: "PREFERENCES_UNCONFIRMED" });
  });
  await waitFor(() => expect(reader.result.current.fetchStatus).toBe("paused"));
  expect(reader.result.current.data).toBeUndefined();
  expect(reads()).toHaveLength(0);
  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(reads()).toHaveLength(1));
  expect(reader.result.current.data).toBeUndefined();
  await act(async () => { recheck.resolve(Response.json(personalEnvelope(receiptsOn))); });
  await waitFor(() => expect(reader.result.current.data).toEqual(personalPreferences(receiptsOn)));
  expect(saves()).toHaveLength(1);
  expect(toast.success).not.toHaveBeenCalled();
});

it("requires readback when a refresh fails during a valid PUT", async () => {
  const putReply = Promise.withResolvers<Response>();
  const recheck = Promise.withResolvers<Response>();
  calls.mockResolvedValueOnce(token()).mockReturnValueOnce(putReply.promise)
    .mockResolvedValueOnce(Response.json({ error: { code: "UNAVAILABLE" } }, { status: 503 }))
    .mockReturnValueOnce(recheck.promise);
  const { result } = renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper });
  let pending!: Promise<unknown>;
  act(() => { pending = result.current.save.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  await act(async () => { await client.refetchQueries(preferencesFilter); });
  expect(client.getQueryState(preferencesFilter.queryKey)?.error).toMatchObject({ status: 503 });
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences());
  await act(async () => {
    putReply.resolve(Response.json(personalEnvelope(receiptsOn)));
    expect(await pending).toMatchObject({
      code: "PREFERENCES_UNCONFIRMED", message: expect.stringMatching(/could not confirm/i),
    });
  });
  await waitFor(() => expect(reads()).toHaveLength(2));
  await waitFor(() => expect(result.current.query.data).toBeUndefined());
  expect(toast.success).not.toHaveBeenCalled();
  await act(async () => { recheck.resolve(Response.json(personalEnvelope(receiptsOn))); });
  await waitFor(() => expect(result.current.query.data).toEqual(personalPreferences(receiptsOn)));
  expect(saves()).toHaveLength(1);
  expect(toast.success).not.toHaveBeenCalled();
});

it("preserves confirmed preferences and allows retry after a definitive refusal", async () => {
  calls.mockResolvedValueOnce(token())
    .mockResolvedValueOnce(Response.json({ error: { message: "Preference rejected" } }, { status: 422 }))
    .mockResolvedValueOnce(Response.json(personalEnvelope(receiptsOn)));
  const { result } = renderHook(useUpdateUserPreferences, { wrapper });
  await act(async () => { await expect(result.current.mutateAsync(receiptsOn)).rejects.toThrow("Preference rejected"); });
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences());
  expect(toast.success).not.toHaveBeenCalled();
  expect(reads()).toHaveLength(0);
  await act(async () => { await result.current.mutateAsync(receiptsOn); });
  expect(saves()).toHaveLength(2);
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences(receiptsOn));
});

it.each([false, true])("retires consent after a refused GET during initial or replacement CSRF (replacement: %s)", async replacement => {
  const delayedToken = Promise.withResolvers<Response>();
  if (replacement) {
    calls.mockResolvedValueOnce(token())
      .mockResolvedValueOnce(Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 }));
  }
  calls.mockReturnValueOnce(delayedToken.promise)
    .mockResolvedValueOnce(Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }))
    .mockResolvedValueOnce(Response.json(personalEnvelope()))
    .mockResolvedValueOnce(Response.json(personalEnvelope(receiptsOn)));
  const { result } = renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper });
  let pending!: Promise<unknown>;
  act(() => { pending = result.current.save.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(requestsFor("/api/csrf-token")).toHaveLength(replacement ? 2 : 1));

  await act(async () => {
    await client.refetchQueries(preferencesFilter);
    expect(client.getQueryState(preferencesFilter.queryKey)?.error).toMatchObject({ status: 403 });
    await client.refetchQueries(preferencesFilter);
    expect(client.getQueryState(preferencesFilter.queryKey)?.status).toBe("success");
    delayedToken.resolve(token());
    expect(await pending).toMatchObject({ message: expect.stringMatching(/reload your current personal preferences/i) });
  });
  expect(saves()).toHaveLength(replacement ? 1 : 0);
  expect(reads()).toHaveLength(2);
  expect(toast.success).not.toHaveBeenCalled();

  await act(async () => { await result.current.save.mutateAsync(receiptsOn); });
  expect(saves()).toHaveLength(replacement ? 2 : 1);
  expect(toast.success).toHaveBeenCalledExactlyOnceWith("Preferences updated successfully");
});

it("retains a refusal status when reading its response body fails", async () => {
  const response = Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
  vi.spyOn(response, "text").mockRejectedValueOnce(new TypeError("Response body interrupted"));
  calls.mockResolvedValueOnce(response);
  const { result } = renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper });
  await act(async () => { await result.current.query.refetch(); });
  // Read the cache: the hook result re-renders only for the query fields a component used.
  const failure = client.getQueryState(preferencesFilter.queryKey)?.error;
  expect(failure).toMatchObject({ status: 403 });
  expect(failure).not.toBeInstanceOf(TypeError);
  await act(async () => {
    await expect(result.current.save.mutateAsync(receiptsOn)).rejects.toThrow(/reload your current personal preferences/i);
  });
  expect(reads()).toHaveLength(1);
  expect(requestsFor("/api/csrf-token")).toHaveLength(0);
  expect(saves()).toHaveLength(0);
});

it("drops both the late acknowledgement and an older queued edit after a refusal, even when the read recovers", async () => {
  const putReply = Promise.withResolvers<Response>();
  const recovered = { defaultAccountFilter: "mine" } as const;
  calls.mockResolvedValueOnce(token()).mockReturnValueOnce(putReply.promise)
    .mockResolvedValueOnce(Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }))
    .mockResolvedValueOnce(Response.json(personalEnvelope(recovered)));
  const first = renderHook(() => ({ query: useUserPreferences(), save: useUpdateUserPreferences() }), { wrapper });
  const queued = renderHook(useUpdateUserPreferences, { wrapper });
  let grant!: Promise<unknown>;
  let owner!: Promise<unknown>;
  act(() => { grant = first.result.current.save.mutateAsync(receiptsOn).catch(error => error); });
  await waitFor(() => expect(saves()).toHaveLength(1));
  act(() => { owner = queued.result.current.mutateAsync({ defaultAccountFilter: "shared" }).catch(error => error); });
  await waitFor(() => expect(queued.result.current.isPaused).toBe(true));
  await act(async () => {
    await client.refetchQueries(preferencesFilter);
    expect(client.getQueryState(preferencesFilter.queryKey)?.error).toMatchObject({ status: 403 });
    await client.refetchQueries(preferencesFilter);
    expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences(recovered));
    putReply.resolve(Response.json(personalEnvelope(receiptsOn)));
    expect(await grant).toMatchObject({ message: expect.stringMatching(/reload your current personal preferences/i) });
    expect(await owner).toMatchObject({ message: expect.stringMatching(/reload your current personal preferences/i) });
  });
  expect(client.getQueryData(preferencesFilter.queryKey)).toEqual(personalPreferences(recovered));
  expect(reads()).toHaveLength(2);
  expect(saves()).toHaveLength(1);
  expect(toast.success).not.toHaveBeenCalled();
});
