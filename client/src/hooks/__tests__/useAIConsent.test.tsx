/**
 * useAIConsent / useUpdateAIConsent Hook Tests (packet R4)
 *
 * Audit finding (a): the Settings "AI Features" consent card called
 * /api/settings/ai-preferences, which does not exist on the server. The real
 * consent endpoints are GET/POST /api/ai/consent (server/modules/ai/ai.routes.ts).
 * These tests pin the hooks to the REAL endpoint path/method/payload and to
 * the REAL (non-V7-enveloped) response shape returned by
 * server/modules/ai/ai.controller.ts getConsent/setConsent.
 */
import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { renderHook, waitFor, act, cleanup } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";

// apiCall() fetches a CSRF token (GET /api/csrf-token) before every mutating
// request. Serve that token transparently so it never consumes a per-test
// mockResolvedValueOnce and never shows up in mockFetch call assertions.
const mockFetch = vi.fn();
const mockCsrf = vi.fn();
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

let previousOnline: boolean;
beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  mockFetch.mockReset();
  mockCsrf.mockReset().mockResolvedValue(Response.json({ csrfToken: "test-csrf" }));
  clearCsrfToken();
  vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/csrf-token") return mockCsrf();
    return mockFetch(input, init);
  });
});

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  clearCsrfToken();
  onlineManager.setOnline(previousOnline);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const createClient = () => new QueryClient({
  defaultOptions: { queries: { retry: false, staleTime: 30_000 }, mutations: { retry: false } },
});
const createWrapper = (queryClient = createClient()) => {
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
};

// Import after mocks
import { useAIConsent, useHouseholdMembers, useUpdateAIConsent } from "../use-settings";

const consentFilter = { queryKey: ["aiConsent"], exact: true } as const;
const disclosureVersion = "v2.0";
const grant = { consentGiven: true, consentVersion: disclosureVersion } as const;
const revoke = { consentGiven: false } as const;
const granted = { ...grant, consentDate: "2026-07-12T00:00:00.000Z" };
const revoked = { ...revoke, consentDate: "2026-07-13T00:00:00.000Z", consentVersion: null };
const activeStatus = { ...granted, currentVersion: disclosureVersion, needsReconsent: false, processors: ["Anthropic", "Google"] };
const inactiveStatus = { ...activeStatus, consentGiven: false, consentDate: null, consentVersion: null };
const owner = { userId: "owner-1", name: "Household owner", role: "owner", joinedAt: "2026-07-01T00:00:00.000Z" } as const;
const signedOrigin = { consent: inactiveStatus, profileId: owner.userId, member: owner };
const posts = () => mockFetch.mock.calls.filter(([url, init]) => url === "/api/ai/consent" && init?.method === "POST");
const reads = () => mockFetch.mock.calls.filter(([url, init]) => url === "/api/ai/consent" && !init?.method);

function seedSignedConsent() {
  activateOperationLifetime(createOperationLifetime({ subject: owner.userId, household: "household-1" }));
  const client = createClient();
  client.setQueryData(["profile"], { id: owner.userId, displayName: "Owner" });
  client.setQueryData(["householdMembers"], [owner]);
  client.setQueryData(consentFilter.queryKey, inactiveStatus);
  return client;
}

describe("useAIConsent", () => {
  it("reads consent status from the real endpoint GET /api/ai/consent", async () => {
    const raw = {
      consentGiven: true,
      consentDate: "2026-07-01T00:00:00.000Z",
      consentVersion: "v1.0",
      currentVersion: "v1.0",
      needsReconsent: false,
    };
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve(raw),
    });

    const { result } = renderHook(() => useAIConsent(), {
      wrapper: createWrapper(),
    });

    await waitFor(() => expect(result.current.isLoading).toBe(false));

    // The real endpoint hit was /api/ai/consent (NOT /api/settings/ai-preferences).
    expect(mockFetch).toHaveBeenCalledWith(
      "/api/ai/consent",
      expect.objectContaining({ credentials: "include" }),
    );

    // Response is NOT V7-enveloped: consumed as-is, no `.data` unwrap.
    expect(result.current.data).toEqual(raw);
  });
});

describe("useUpdateAIConsent", () => {
  it("grants consent via POST /api/ai/consent naming the disclosure version shown, with a CSRF header", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          consentGiven: true,
          consentDate: "2026-07-12T00:00:00.000Z",
          consentVersion: "v2.0",
        }),
    });

    const { result } = renderHook(() => useUpdateAIConsent(), {
      wrapper: createWrapper(),
    });

    let mutationResult: unknown;
    await act(async () => {
      mutationResult = await result.current.mutateAsync({ consentGiven: true, consentVersion: "v2.0" });
    });

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/ai/consent",
      expect.objectContaining({
        method: "POST",
        credentials: "include",
        body: JSON.stringify({ consentGiven: true, consentVersion: "v2.0" }),
        headers: expect.objectContaining({
          "x-csrf-token": "test-csrf",
          "Content-Type": "application/json",
        }),
      }),
    );

    // Not V7-enveloped: mutateAsync resolves the raw response as-is.
    expect(mutationResult).toEqual({
      consentGiven: true,
      consentDate: "2026-07-12T00:00:00.000Z",
      consentVersion: "v2.0",
    });
    await waitFor(() =>
      expect(result.current.data).toEqual({
        consentGiven: true,
        consentDate: "2026-07-12T00:00:00.000Z",
        consentVersion: "v2.0",
      }),
    );
  });

  it("revokes consent via POST /api/ai/consent with { consentGiven: false }", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: true,
      json: () =>
        Promise.resolve({
          consentGiven: false,
          consentDate: "2026-07-12T00:00:00.000Z",
          consentVersion: null,
        }),
    });

    const { result } = renderHook(() => useUpdateAIConsent(), {
      wrapper: createWrapper(),
    });

    let mutationResult: { consentGiven: boolean } | undefined;
    await act(async () => {
      mutationResult = (await result.current.mutateAsync({ consentGiven: false })) as {
        consentGiven: boolean;
      };
    });

    expect(mockFetch).toHaveBeenCalledWith(
      "/api/ai/consent",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ consentGiven: false }),
      }),
    );
    expect(mutationResult?.consentGiven).toBe(false);
    await waitFor(() => expect(result.current.data?.consentGiven).toBe(false));
  });

  it.each(["query manager", "browser status"])("never queues a decision when offline according to %s", async source => {
    const client = createClient();
    const { result } = renderHook(() => useUpdateAIConsent(), { wrapper: createWrapper(client) });
    const browserStatus = vi.spyOn(window.navigator, "onLine", "get").mockReturnValue(true);
    await act(async () => {
      if (source === "query manager") onlineManager.setOnline(false);
      else {
        browserStatus.mockReturnValue(false);
        window.dispatchEvent(new Event("offline"));
      }
      result.current.mutate(grant);
      await expect(result.current.mutateAsync(revoke)).rejects.toThrow(/internet connection/);
    });
    expect(result.current.online).toBe(false);
    expect(client.isMutating()).toBe(0);
    expect(mockCsrf).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
    await act(async () => {
      browserStatus.mockReturnValue(true);
      onlineManager.setOnline(true);
      window.dispatchEvent(new Event("online"));
    });
    expect(result.current.online).toBe(true);
    expect(posts()).toHaveLength(0);

    mockFetch.mockResolvedValueOnce(Response.json(granted));
    await act(async () => {
      await expect(result.current.mutateAsync(grant)).resolves.toEqual(granted);
    });
    expect(posts()).toHaveLength(1);
  });

  it.each([false, true])("requires fresh consent after a disconnect during CSRF (replacement: %s)", async replacement => {
    const heldToken = Promise.withResolvers<Response>();
    if (replacement) {
      mockCsrf.mockResolvedValueOnce(Response.json({ csrfToken: "first" }));
      mockFetch.mockResolvedValueOnce(Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 }));
    }
    mockCsrf.mockReturnValueOnce(heldToken.promise);
    const { result } = renderHook(() => useUpdateAIConsent(), { wrapper: createWrapper() });
    let change: Promise<unknown>;
    act(() => { change = result.current.mutateAsync(grant).catch(error => error); });
    await waitFor(() => expect(mockCsrf).toHaveBeenCalledTimes(replacement ? 2 : 1));

    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      heldToken.resolve(Response.json({ csrfToken: "fresh" }));
      expect(await change).toEqual(expect.objectContaining({ message: expect.stringMatching(/internet connection/) }));
    });
    expect(posts()).toHaveLength(replacement ? 1 : 0);
    expect(reads()).toHaveLength(0);
    expect(toast.success).not.toHaveBeenCalled();

    mockFetch.mockResolvedValueOnce(Response.json(granted));
    await act(async () => { await result.current.mutateAsync(grant); });
    expect(posts()).toHaveLength(replacement ? 2 : 1);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("admits one decision across simultaneous callers and a remount", async () => {
    const heldPost = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(heldPost.promise);
    const client = createClient();
    const wrapper = createWrapper(client);
    const first = renderHook(() => useUpdateAIConsent(), { wrapper });
    const second = renderHook(() => useUpdateAIConsent(), { wrapper });
    act(() => {
      first.result.current.mutate(grant);
      second.result.current.mutate(revoke);
    });
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(JSON.parse(String(posts()[0]?.[1]?.body))).toEqual(grant);
    await waitFor(() => expect(second.result.current.isPending).toBe(true));
    first.unmount();
    const remounted = renderHook(() => useUpdateAIConsent(), { wrapper });
    expect(remounted.result.current.isPending).toBe(true);
    await act(async () => {
      await expect(remounted.result.current.mutateAsync(revoke)).rejects.toThrow(/already in progress/);
      heldPost.resolve(Response.json(granted));
    });
    await waitFor(() => expect(remounted.result.current.isPending).toBe(false));
    expect(posts()).toHaveLength(1);
    expect(client.getQueryData(consentFilter.queryKey)).toMatchObject(granted);

    mockFetch.mockResolvedValueOnce(Response.json(revoked));
    await act(async () => { await remounted.result.current.mutateAsync(revoke); });
    expect(posts().map(([, init]) => JSON.parse(String(init.body)))).toEqual([grant, revoke]);
  });

  it.each([
    { name: "role", key: ["householdMembers"], changed: [{ ...owner, role: "member" }] },
    { name: "membership", key: ["householdMembers"], changed: [{ ...owner, joinedAt: "2026-07-02T00:00:00.000Z" }] },
    { name: "profile subject", key: ["profile"], changed: { id: "someone-else" } },
    { name: "consent", key: consentFilter.queryKey, changed: activeStatus },
  ])("retires the signed decision when the cached $name changes during CSRF", async ({ key, changed }) => {
    const client = seedSignedConsent();
    const token = Promise.withResolvers<Response>();
    mockCsrf.mockReturnValueOnce(token.promise);
    const { result } = renderHook(() => useUpdateAIConsent(signedOrigin), { wrapper: createWrapper(client) });
    let change: Promise<unknown>;
    act(() => { change = result.current.mutateAsync(grant).catch(error => error); });
    await waitFor(() => expect(mockCsrf).toHaveBeenCalledTimes(1));

    await act(async () => {
      const previous = client.getQueryData(key);
      client.setQueryData(key, changed);
      client.setQueryData(key, previous);
      token.resolve(Response.json({ csrfToken: "test-csrf" }));
      expect(await change).toMatchObject({ message: expect.stringMatching(/review the current AI consent/) });
    });
    expect(posts()).toHaveLength(0);
    expect(toast.success).not.toHaveBeenCalled();

    mockFetch.mockResolvedValueOnce(Response.json(granted));
    await act(async () => { await result.current.mutateAsync(grant); });
    expect(posts()).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("rejects a signed click from an older displayed decision before CSRF", async () => {
    const client = seedSignedConsent();
    const { result } = renderHook(() => useUpdateAIConsent(signedOrigin), { wrapper: createWrapper(client) });
    await act(async () => {
      client.setQueryData(consentFilter.queryKey, activeStatus);
      await expect(result.current.mutateAsync(grant)).rejects.toThrow(/review the current AI consent/);
    });
    expect(mockCsrf).not.toHaveBeenCalled();
    expect(posts()).toHaveLength(0);
  });

  it("honors a real roster refusal during a CSRF replacement even after the roster recovers", async () => {
    const client = seedSignedConsent();
    const replacement = Promise.withResolvers<Response>();
    mockCsrf.mockResolvedValueOnce(Response.json({ csrfToken: "first" })).mockReturnValueOnce(replacement.promise);
    mockFetch.mockImplementation(async (url, init) => {
      if (url === "/api/ai/consent" && init?.method === "POST") {
        return posts().length === 1
          ? Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 })
          : Response.json(granted);
      }
      if (url === "/api/household/members") {
        const count = mockFetch.mock.calls.filter(([path]) => path === url).length;
        return count === 1 ? Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 })
          : Response.json({ success: true, data: { members: [owner] } });
      }
      throw new Error(`Unexpected request to ${url}`);
    });
    const { result } = renderHook(() => ({ roster: useHouseholdMembers(), save: useUpdateAIConsent(signedOrigin) }),
      { wrapper: createWrapper(client) });
    let change: Promise<unknown>;
    act(() => { change = result.current.save.mutateAsync(grant).catch(error => error); });
    await waitFor(() => expect(mockCsrf).toHaveBeenCalledTimes(2));

    await act(async () => {
      await result.current.roster.refetch();
      expect(client.getQueryState(["householdMembers"])?.error).toMatchObject({ status: 403 });
      expect(client.getQueryData(["householdMembers"])).toEqual([owner]);
      await result.current.roster.refetch();
      replacement.resolve(Response.json({ csrfToken: "replacement" }));
      expect(await change).toMatchObject({ message: expect.stringMatching(/review the current AI consent/) });
    });
    expect(posts()).toHaveLength(1);
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => { await result.current.save.mutateAsync(grant); });
    expect(posts()).toHaveLength(2);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("allows a CSRF replacement with unchanged signed consent and authority", async () => {
    const client = seedSignedConsent();
    mockCsrf.mockResolvedValueOnce(Response.json({ csrfToken: "first" }))
      .mockResolvedValueOnce(Response.json({ csrfToken: "replacement" }));
    mockFetch.mockResolvedValueOnce(Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 }))
      .mockResolvedValueOnce(Response.json(granted));
    const { result } = renderHook(() => useUpdateAIConsent(signedOrigin), { wrapper: createWrapper(client) });
    await act(async () => {
      await expect(result.current.mutateAsync(grant)).resolves.toEqual(granted);
    });
    expect(mockCsrf).toHaveBeenCalledTimes(2);
    expect(posts().map(([, init]) => init.headers["x-csrf-token"])).toEqual(["first", "replacement"]);
    expect(posts().map(([, init]) => JSON.parse(String(init.body)))).toEqual([grant, grant]);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("AI features enabled");
  });

  it("keeps a signed decision through unrelated profile edits and a warm transient roster failure", async () => {
    const client = seedSignedConsent();
    const token = Promise.withResolvers<Response>();
    mockCsrf.mockReturnValueOnce(token.promise);
    mockFetch.mockImplementation(async (url, init) => {
      if (url === "/api/household/members") return Response.json({ error: { code: "UNAVAILABLE" } }, { status: 503 });
      if (url === "/api/ai/consent" && init?.method === "POST") return Response.json(granted);
      throw new Error(`Unexpected request to ${url}`);
    });
    const { result } = renderHook(() => ({ roster: useHouseholdMembers(), save: useUpdateAIConsent(signedOrigin) }),
      { wrapper: createWrapper(client) });
    let change: Promise<unknown>;
    act(() => { change = result.current.save.mutateAsync(grant).catch(error => error); });
    await waitFor(() => expect(mockCsrf).toHaveBeenCalledTimes(1));
    await act(async () => {
      client.setQueryData(["profile"], { id: owner.userId, displayName: "Updated display name" });
      await result.current.roster.refetch();
      expect(client.getQueryState(["householdMembers"])?.error).toMatchObject({ status: 503 });
      token.resolve(Response.json({ csrfToken: "test-csrf" }));
      expect(await change).toEqual(granted);
    });
    expect(posts()).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("AI features enabled");
  });

  it.each([
    { name: "a lost reply", reply: () => { throw new TypeError("Connection lost after dispatch"); } },
    { name: "an enveloped acknowledgement", reply: () => Response.json({ success: true, data: granted }) },
    { name: "the opposite consent decision", reply: () => Response.json(revoked) },
    { name: "a different disclosure version", reply: () => Response.json({ ...granted, consentVersion: "v1.0" }) },
  ])("requires a fresh GET after $name", async ({ reply }) => {
    const staleRead = Promise.withResolvers<Response>();
    const recheck = Promise.withResolvers<Response>();
    // Leave the initial POST response pending so the older GET can start first.
    const replyGate = Promise.withResolvers<void>();
    mockFetch.mockResolvedValueOnce(Response.json(inactiveStatus))
      .mockImplementationOnce(async () => { await replyGate.promise; return reply(); })
      .mockReturnValueOnce(staleRead.promise)
      .mockReturnValueOnce(recheck.promise);
    const client = createClient();
    const { result } = renderHook(() => ({ status: useAIConsent(), save: useUpdateAIConsent() }), { wrapper: createWrapper(client) });
    await waitFor(() => expect(result.current.status.data).toEqual(inactiveStatus));
    act(() => { result.current.save.mutate(grant); });
    await waitFor(() => expect(posts()).toHaveLength(1));
    act(() => { void client.refetchQueries(consentFilter); });
    await waitFor(() => expect(reads()).toHaveLength(2));
    await act(async () => { replyGate.resolve(); });
    await waitFor(() => expect(reads()).toHaveLength(3));
    await waitFor(() => expect(result.current.save.isPending).toBe(false));
    expect(result.current.status.data).toBeUndefined();
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);

    await act(async () => {
      staleRead.resolve(Response.json(inactiveStatus));
      await expect(result.current.save.mutateAsync(grant)).rejects.toThrow(/load the current AI consent status/);
    });
    expect(posts()).toHaveLength(1);
    expect(result.current.status.data).toBeUndefined();
    await act(async () => { recheck.resolve(Response.json(activeStatus)); });
    await waitFor(() => expect(result.current.status.data).toEqual(activeStatus));
    expect(posts()).toHaveLength(1);
    expect(reads()).toHaveLength(3);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("cancels the old consent read before publishing a valid revoke acknowledgement", async () => {
    const heldRead = Promise.withResolvers<Response>();
    const heldPost = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(Response.json(activeStatus)).mockReturnValueOnce(heldPost.promise).mockReturnValueOnce(heldRead.promise);
    const client = createClient();
    const { result } = renderHook(() => ({ status: useAIConsent(), save: useUpdateAIConsent() }), { wrapper: createWrapper(client) });
    await waitFor(() => expect(result.current.status.data).toEqual(activeStatus));
    act(() => { result.current.save.mutate(revoke); });
    await waitFor(() => expect(posts()).toHaveLength(1));
    let refresh: Promise<void>;
    act(() => { refresh = client.refetchQueries(consentFilter); });
    await waitFor(() => expect(reads()).toHaveLength(2));
    await act(async () => { heldPost.resolve(Response.json(revoked)); });
    const confirmed = { ...activeStatus, ...revoked };
    await waitFor(() => expect(result.current.status.data).toEqual(confirmed));
    await act(async () => {
      heldRead.resolve(Response.json(activeStatus));
      await refresh;
    });
    expect(client.getQueryData(consentFilter.queryKey)).toEqual(confirmed);
    expect(reads()).toHaveLength(2);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("AI features disabled");
  });

  it.each([
    { name: "a newer revocation", conflictingRead: true, failedRefresh: false, invalidate: false },
    { name: "a newer revocation followed by a failed refresh", conflictingRead: true, failedRefresh: true, invalidate: false },
    { name: "a failed refresh without a newer decision", conflictingRead: false, failedRefresh: true, invalidate: false },
    { name: "an invalidation without a newer decision", conflictingRead: false, failedRefresh: false, invalidate: true },
  ])("requires readback before accepting a valid grant reply after $name", async ({ conflictingRead, failedRefresh, invalidate }) => {
    const post = Promise.withResolvers<Response>();
    const recheck = Promise.withResolvers<Response>();
    const latestRevocation = { ...activeStatus, ...revoked };
    mockFetch.mockResolvedValueOnce(Response.json(inactiveStatus)).mockReturnValueOnce(post.promise);
    if (conflictingRead) mockFetch.mockResolvedValueOnce(Response.json(latestRevocation));
    if (failedRefresh) mockFetch.mockResolvedValueOnce(Response.json({ error: { code: "UNAVAILABLE" } }, { status: 503 }));
    mockFetch.mockReturnValueOnce(recheck.promise);
    const client = createClient();
    const { result } = renderHook(() => ({ status: useAIConsent(), save: useUpdateAIConsent() }), { wrapper: createWrapper(client) });
    await waitFor(() => expect(result.current.status.data).toEqual(inactiveStatus));
    const readCountAtSend = client.getQueryState(consentFilter.queryKey)?.dataUpdateCount;
    act(() => { result.current.save.mutate(grant); });
    await waitFor(() => expect(posts()).toHaveLength(1));
    if (conflictingRead) {
      await act(async () => { await client.refetchQueries(consentFilter); });
      expect(client.getQueryData(consentFilter.queryKey)).toEqual(latestRevocation);
    }
    if (failedRefresh) {
      await act(async () => { await client.refetchQueries(consentFilter); });
      expect(client.getQueryState(consentFilter.queryKey)).toMatchObject({ status: "error", error: { status: 503 } });
    }
    if (invalidate) {
      await act(async () => { await client.invalidateQueries({ ...consentFilter, refetchType: "none" }); });
      expect(client.getQueryState(consentFilter.queryKey)?.isInvalidated).toBe(true);
    }
    expect(client.getQueryState(consentFilter.queryKey)?.dataUpdateCount).toBe(
      (readCountAtSend ?? 0) + Number(conflictingRead),
    );
    expect(client.getQueryData(consentFilter.queryKey)).toEqual(conflictingRead ? latestRevocation : inactiveStatus);
    const readsBeforeReadback = reads().length;
    expect(readsBeforeReadback).toBe(1 + Number(conflictingRead) + Number(failedRefresh));

    await act(async () => { post.resolve(Response.json(granted)); });
    await waitFor(() => expect(reads()).toHaveLength(readsBeforeReadback + 1));
    await waitFor(() => expect(result.current.status.data).toBeUndefined());
    await waitFor(() => expect(result.current.save.isPending).toBe(false));
    await act(async () => {
      await expect(result.current.save.mutateAsync(grant)).rejects.toThrow(/load the current AI consent status/);
    });
    expect(posts()).toHaveLength(1);
    expect(toast.success).not.toHaveBeenCalled();
    await act(async () => { recheck.resolve(Response.json(latestRevocation)); });
    await waitFor(() => expect(result.current.status.data).toEqual(latestRevocation));
    expect(result.current.status.isSuccess).toBe(true);
    expect(posts()).toHaveLength(1);
    expect(reads()).toHaveLength(readsBeforeReadback + 1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("suppresses a dispatched reply and stale callbacks after the signed session changes", async () => {
    activateOperationLifetime(createOperationLifetime({ subject: "previous-user", household: "previous-household" }));
    const heldPost = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(heldPost.promise);
    const client = createClient();
    const callback = vi.fn();
    const { result } = renderHook(() => useUpdateAIConsent(), { wrapper: createWrapper(client) });
    let change: Promise<unknown>;
    act(() => { change = result.current.mutateAsync(grant, { onSuccess: callback, onError: callback }).catch(error => error); });
    await waitFor(() => expect(posts()).toHaveLength(1));
    expect(posts()[0]?.[1]?.headers).toMatchObject({
      "X-Capital-Subject": "previous-user", "X-Capital-Household": "previous-household",
    });
    activateOperationLifetime(createOperationLifetime({ subject: "new-user", household: "new-household" }));
    client.setQueryData(consentFilter.queryKey, inactiveStatus);
    await act(async () => {
      heldPost.resolve(Response.json(granted));
      expect(await change).toMatchObject({ name: "StaleOperationError" });
    });
    expect(client.getQueryData(consentFilter.queryKey)).toEqual(inactiveStatus);
    expect(reads()).toHaveLength(0);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(callback).not.toHaveBeenCalled();
  });
});
