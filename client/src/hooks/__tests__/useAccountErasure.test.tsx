/**
 * AH-08 (d): the erasure screen calls POST /api/settings/account/delete with
 * the CSRF token and the password the controller checks, leaves only after
 * the server confirms, and keeps no password in the mutation cache.
 */
import { afterEach, describe, it, expect, beforeEach, vi } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { MutationCache, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { clearCsrfToken, registerStepUpHandler } from "@/lib/api";
import { userErrorMessage } from "@/lib/errorCopy";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import {
  AccountErasureOfflineError,
  getAccountErasureRefusalCode,
  useAccountErasure,
  useForgetErasurePassword,
} from "../useAccountErasure";

const mockFetch = vi.fn();
const mockCsrf = vi.fn<() => Promise<Response>>();
const csrf = (csrfToken: string) => Response.json({ csrfToken });
global.fetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
  if (String(input) === "/api/csrf-token") return mockCsrf();
  return mockFetch(input, init);
}) as unknown as typeof fetch;

let client: QueryClient;
let wasOnline: boolean;
function wrapper({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

describe("useAccountErasure", () => {
  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    vi.clearAllMocks();
    mockFetch.mockReset();
    mockCsrf.mockReset().mockImplementation(async () => csrf("test-csrf"));
    clearCsrfToken();
    client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  });

  afterEach(() => {
    cleanup();
    client.clear();
    retireOperationLifetime();
    registerStepUpHandler(null);
    onlineManager.setOnline(wasOnline);
  });

  it("posts the password with the CSRF token and leaves once the server confirms", async () => {
    activateOperationLifetime(createOperationLifetime({ subject: "fixture-subject", household: "fixture-household" }));
    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true, data: null }) });
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Password-1"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const [url, init] = mockFetch.mock.calls.at(-1)!;
    expect(url).toBe("/api/settings/account/delete");
    expect(init.method).toBe("POST");
    expect(init.headers["x-csrf-token"]).toBe("test-csrf");
    expect(init.headers).toMatchObject({
      "X-Capital-Subject": "fixture-subject", "X-Capital-Household": "fixture-household",
    });
    expect(JSON.parse(init.body)).toEqual({ password: "Synthetic-Password-1" });
    expect(onErased).toHaveBeenCalledTimes(1);
  });

  it("stays put when the server refuses the password", async () => {
    mockFetch.mockResolvedValueOnce({
      ok: false, status: 401, headers: new Headers(),
      json: async () => ({ success: false, error: { code: "INVALID_CREDENTIALS", message: "Password is incorrect" } }),
    });
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("wrong"));
    await waitFor(() => expect(result.current.isError).toBe(true));

    expect(result.current.error).toMatchObject({ code: "INVALID_CREDENTIALS", status: 401 });
    expect(result.current.isPending).toBe(false);
    expect(result.current.unconfirmed).toBe(false);
    expect(onErased).not.toHaveBeenCalled();
  });

  it("admits no offline mutation and sends only one fresh explicit request after reconnect", async () => {
    onlineManager.setOnline(false);
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Offline-Password"));
    expect(client.getMutationCache().getAll()).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => {
      onlineManager.setOnline(true);
      await client.resumePausedMutations();
    });
    expect(fetch).not.toHaveBeenCalled();

    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true }) });
    act(() => {
      result.current.mutate("Synthetic-Online-Password");
      result.current.mutate("Synthetic-Duplicate-Password");
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ password: "Synthetic-Online-Password" });
    expect(onErased).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("settles without transport after a preflight disconnect (reconnected: %s)", async reconnect => {
    client = new QueryClient({
      mutationCache: new MutationCache({ onMutate: () => {
        onlineManager.setOnline(false);
        if (reconnect) onlineManager.setOnline(true);
      } }),
      defaultOptions: { mutations: { retry: 1, retryDelay: 0 } },
    });
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Interrupted-Password"));
    await waitFor(() => expect(result.current.error).toBeInstanceOf(AccountErasureOfflineError));
    expect(result.current.isPending).toBe(false);
    expect(client.getMutationCache().getAll().some(mutation => mutation.state.isPaused)).toBe(false);
    const [attempt] = client.getMutationCache().getAll();
    expect(attempt.state.failureCount).toBe(1);
    expect(attempt.state.variables).toBeUndefined();
    expect(attempt.options.meta?.suppressErrorToast).toBe(true);
    expect(fetch).not.toHaveBeenCalled();

    await act(async () => {
      onlineManager.setOnline(true);
      await client.resumePausedMutations();
    });
    expect(fetch).not.toHaveBeenCalled();
    expect(onErased).not.toHaveBeenCalled();
  });

  it("requires a fresh attempt if connectivity is lost while the initial CSRF token is held", async () => {
    const token = Promise.withResolvers<Response>();
    mockCsrf.mockReturnValueOnce(token.promise);
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Interrupted-Password"));
    await waitFor(() => expect(mockCsrf).toHaveBeenCalledTimes(1));
    expect(client.getMutationCache().getAll()[0]?.state.variables).toBeUndefined();
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      token.resolve(csrf("held-token"));
    });

    await waitFor(() => expect(result.current.error).toBeInstanceOf(AccountErasureOfflineError));
    expect(result.current.unconfirmed).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(onErased).not.toHaveBeenCalled();

    mockFetch.mockResolvedValueOnce(Response.json({ success: true }));
    act(() => result.current.mutate("Synthetic-Fresh-Password"));
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(JSON.parse(mockFetch.mock.calls[0][1].body)).toEqual({ password: "Synthetic-Fresh-Password" });
    expect(onErased).toHaveBeenCalledTimes(1);
  });

  it.each(["HTTP 503", "invalid token"])("treats an initial CSRF GET with %s as a known preparation failure", async failure => {
    mockCsrf.mockResolvedValueOnce(failure === "HTTP 503"
      ? new Response(null, { status: 503 })
      : Response.json({ csrfToken: null }));
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Password-1"));

    await waitFor(() => expect(getAccountErasureRefusalCode(result.current.error)).toBe("ERASURE_PREPARATION_FAILED"));
    expect(result.current.error).not.toBeInstanceOf(AccountErasureOfflineError);
    expect(result.current.unconfirmed).toBe(false);
    expect(mockFetch).not.toHaveBeenCalled();
    expect(onErased).not.toHaveBeenCalled();
  });

  it.each([false, true])("replays a CSRF refusal only if online while the replacement token is held (interrupted: %s)", async interrupted => {
    const token = Promise.withResolvers<Response>();
    mockCsrf.mockResolvedValueOnce(csrf("stale-token")).mockReturnValueOnce(token.promise);
    mockFetch.mockResolvedValueOnce(Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 }));
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Refused-Password"));
    await waitFor(() => expect(mockCsrf).toHaveBeenCalledTimes(2));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(mockFetch.mock.calls[0][1].headers["x-csrf-token"]).toBe("stale-token");
    if (!interrupted) mockFetch.mockResolvedValueOnce(Response.json({ success: true }));
    await act(async () => {
      if (interrupted) {
        window.dispatchEvent(new Event("offline"));
        window.dispatchEvent(new Event("online"));
      }
      token.resolve(csrf("replacement-token"));
    });

    if (interrupted) {
      await waitFor(() => expect(result.current.isError).toBe(true));
      expect(getAccountErasureRefusalCode(result.current.error)).toBe("ERASURE_RETRY_INTERRUPTED");
      expect(result.current.error).not.toBeInstanceOf(AccountErasureOfflineError);
      expect(userErrorMessage(result.current.error, "Please try again.")).toBe("Please try again.");
      expect(result.current.unconfirmed).toBe(false);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(onErased).not.toHaveBeenCalled();
      mockFetch.mockResolvedValueOnce(Response.json({ success: true }));
      act(() => result.current.mutate("Synthetic-Fresh-Password"));
    }
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(mockFetch.mock.calls[1][1].headers["x-csrf-token"]).toBe("replacement-token");
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toEqual({
      password: interrupted ? "Synthetic-Fresh-Password" : "Synthetic-Refused-Password",
    });
    expect(onErased).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("replays a confirmed step-up only if online throughout (interrupted: %s)", async interrupted => {
    const stepUp = Promise.withResolvers<boolean>();
    const requestStepUp = vi.fn(() => stepUp.promise);
    registerStepUpHandler(requestStepUp);
    mockFetch.mockResolvedValueOnce(Response.json({
      error: { code: "STEP_UP_REQUIRED" }, level: "DESTRUCTIVE",
    }, { status: 401 }));
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Step-Up-Password"));
    await waitFor(() => expect(requestStepUp).toHaveBeenCalledExactlyOnceWith("DESTRUCTIVE"));
    if (!interrupted) mockFetch.mockResolvedValueOnce(Response.json({ success: true }));
    await act(async () => {
      if (interrupted) {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
      stepUp.resolve(true);
    });

    if (interrupted) {
      await waitFor(() => expect(getAccountErasureRefusalCode(result.current.error)).toBe("ERASURE_RETRY_INTERRUPTED"));
      expect(result.current.error).not.toBeInstanceOf(AccountErasureOfflineError);
      expect(result.current.unconfirmed).toBe(false);
      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(onErased).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(result.current.isSuccess).toBe(true));
      expect(mockFetch).toHaveBeenCalledTimes(2);
      expect(mockFetch.mock.calls[1][1].body).toBe(mockFetch.mock.calls[0][1].body);
      expect(onErased).toHaveBeenCalledTimes(1);
    }
  });

  it.each(["CSRF refresh", "step-up"])("keeps a known refusal if %s fails before replay can dispatch", async preparation => {
    if (preparation === "CSRF refresh") {
      mockCsrf.mockResolvedValueOnce(csrf("stale-token")).mockResolvedValueOnce(new Response(null, { status: 503 }));
      mockFetch.mockResolvedValueOnce(Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 }));
    } else {
      registerStepUpHandler(async () => { throw new TypeError("Synthetic step-up transport failure"); });
      mockFetch.mockResolvedValueOnce(Response.json({
        error: { code: "STEP_UP_REQUIRED" }, level: "DESTRUCTIVE",
      }, { status: 401 }));
    }
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Refused-Password"));

    await waitFor(() => expect(getAccountErasureRefusalCode(result.current.error)).toBe("ERASURE_RETRY_INTERRUPTED"));
    expect(result.current.error).not.toBeInstanceOf(AccountErasureOfflineError);
    expect(result.current.unconfirmed).toBe(false);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(onErased).not.toHaveBeenCalled();
  });

  it.each(["reset", "unmount"])("does not request step-up if the first POST is refused after %s", async cancel => {
    const response = Promise.withResolvers<Response>();
    const requestStepUp = vi.fn(async () => true);
    registerStepUpHandler(requestStepUp);
    mockFetch.mockReturnValueOnce(response.promise);
    const onErased = vi.fn();
    const original = renderHook(() => useAccountErasure(onErased), { wrapper });
    act(() => original.result.current.mutate("Synthetic-Erasure-Password"));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledOnce());
    const [attempt] = client.getMutationCache().getAll();
    expect(attempt.state.variables).toBeUndefined();
    if (cancel === "unmount") original.unmount();
    else act(() => original.result.current.reset());

    const next = renderHook(() => useAccountErasure(onErased), { wrapper });
    expect(next.result.current.isPending).toBe(true);
    await act(async () => {
      response.resolve(Response.json({ error: { code: "STEP_UP_REQUIRED" }, level: "DESTRUCTIVE" }, { status: 401 }));
    });
    await waitFor(() => expect(next.result.current.isPending).toBe(false));
    expect(getAccountErasureRefusalCode(attempt.state.error)).toBe("ERASURE_RETRY_INTERRUPTED");
    expect(next.result.current.unconfirmed).toBe(false);
    expect(requestStepUp).not.toHaveBeenCalled();
    expect(mockFetch).toHaveBeenCalledOnce();
    expect(onErased).not.toHaveBeenCalled();
  });

  it("does not adopt a new session during mutation preflight", async () => {
    const preflight = Promise.withResolvers<void>();
    const onMutate = vi.fn(() => preflight.promise);
    client = new QueryClient({ mutationCache: new MutationCache({ onMutate }) });
    activateOperationLifetime(createOperationLifetime({ subject: "original-subject" }));
    const onErased = vi.fn();
    const { result } = renderHook(() => useAccountErasure(onErased), { wrapper });

    act(() => result.current.mutate("Synthetic-Original-Password"));
    await waitFor(() => expect(onMutate).toHaveBeenCalledTimes(1));
    await act(async () => {
      activateOperationLifetime(createOperationLifetime({ subject: "new-subject" }));
      preflight.resolve();
    });
    await waitFor(() => expect(result.current.isError).toBe(true));
    expect(result.current.unconfirmed).toBe(false);
    expect(fetch).not.toHaveBeenCalled();
    expect(onErased).not.toHaveBeenCalled();
  });

  it.each(["reset", "unmount"])("prevents an unsent erasure from dispatching after %s while CSRF is held", async cancel => {
    const token = Promise.withResolvers<Response>();
    mockCsrf.mockReturnValueOnce(token.promise);
    const original = renderHook(() => useAccountErasure(vi.fn()), { wrapper });
    act(() => original.result.current.mutate("Synthetic-Unmounted-Password"));
    await waitFor(() => expect(mockCsrf).toHaveBeenCalledTimes(1));
    const [attempt] = client.getMutationCache().getAll();
    if (cancel === "unmount") original.unmount();
    else act(() => original.result.current.reset());

    await act(async () => { token.resolve(csrf("held-token")); });
    await waitFor(() => expect(attempt.state.status).toBe("error"));
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it("forgets a pending attempt's password on request", async () => {
    const response = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(response.promise);
    const onErased = vi.fn();
    const { result } = renderHook(() => ({ erase: useAccountErasure(onErased), forget: useForgetErasurePassword() }), { wrapper });

    act(() => result.current.erase.mutate("Synthetic-Password-1"));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    expect(client.getMutationCache().getAll()).toHaveLength(1);
    act(() => result.current.forget());

    expect(client.getMutationCache().getAll()).toHaveLength(0);
    await act(async () => {
      onlineManager.setOnline(false);
      response.resolve(Response.json({ success: true }));
    });
    await waitFor(() => expect(result.current.erase.isSuccess).toBe(true));
    expect(onErased).toHaveBeenCalledTimes(1);
  });

  it("blocks a second erasure after remount until the unconfirmed outcome is acknowledged", async () => {
    const originalResponse = Promise.withResolvers<never>();
    mockFetch.mockReturnValueOnce(originalResponse.promise);
    const originalErased = vi.fn();
    const original = renderHook(() => ({
      erase: useAccountErasure(originalErased),
      forget: useForgetErasurePassword(),
    }), { wrapper });

    act(() => original.result.current.erase.mutate("Synthetic-Original-Password"));
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    const [originalAttempt] = client.getMutationCache().getAll();
    expect(originalAttempt.state.status).toBe("pending");
    expect(originalAttempt.state.variables).toBeUndefined();
    act(() => original.result.current.forget());
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    original.unmount();

    const nextErased = vi.fn();
    const next = renderHook(() => useAccountErasure(nextErased), { wrapper });
    expect(next.result.current.isPending).toBe(true);
    act(() => next.result.current.mutate("Synthetic-Blocked-Password"));
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      originalResponse.reject(new TypeError("Synthetic lost response"));
    });
    expect(originalAttempt.state.status).toBe("error");
    expect(originalErased).not.toHaveBeenCalled();
    expect(next.result.current.isPending).toBe(false);
    expect(next.result.current.unconfirmed).toBe(true);
    act(() => {
      next.result.current.reset();
      next.result.current.mutate("Synthetic-Unacknowledged-Password");
    });
    expect(next.result.current.unconfirmed).toBe(true);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    mockFetch.mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ success: true }) });
    act(() => next.result.current.acknowledgeUnconfirmed());
    expect(next.result.current.unconfirmed).toBe(false);
    act(() => next.result.current.mutate("Synthetic-Fresh-Password"));
    await waitFor(() => expect(next.result.current.isSuccess).toBe(true));
    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(JSON.parse(mockFetch.mock.calls[1][1].body)).toEqual({ password: "Synthetic-Fresh-Password" });
    expect(nextErased).toHaveBeenCalledTimes(1);
  });
});
