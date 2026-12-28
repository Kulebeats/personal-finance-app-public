import type { ReactNode } from "react";
import { MutationCache, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HouseholdActionOfflineError, useHouseholdActionMutation } from "@/hooks/household-action-online";
import { useLeaveHousehold, useTransferOwnership } from "@/hooks/use-household-membership";
import { useRemoveMember, useUpdateMemberRole } from "@/hooks/use-settings";
import { apiCall, clearCsrfToken, registerStepUpHandler } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime, StaleOperationError } from "@/lib/operation-lifetime";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn() }),
}));

function useActions() {
  return {
    role: useUpdateMemberRole(),
    remove: useRemoveMember(),
    leave: useLeaveHousehold(),
    transfer: useTransferOwnership(),
  };
}
type Actions = ReturnType<typeof useActions>;
const actions = [
  { name: "role update", submit: ({ role }: Actions) => role.mutateAsync({ userId: "peer", role: "view_only" }) },
  { name: "removal", submit: ({ remove }: Actions) => remove.mutateAsync("peer") },
  { name: "leave", submit: ({ leave }: Actions) => leave.mutateAsync() },
  { name: "ownership transfer", submit: ({ transfer }: Actions) => transfer.mutateAsync("peer") },
];
const rolePath = "/household/members/peer/role";
const rosterKey = ["householdMembers"];
const roster = [
  { userId: "actor", name: "Actor", role: "owner", joinedAt: null },
  { userId: "peer", name: "Peer", role: "member", joinedAt: null },
];
const original = { subject: "actor", household: "household" };
const token = (csrfToken: string) => Response.json({ csrfToken });
const refused = (status: number, code: string) => Response.json({ error: { code } }, { status });

let client: QueryClient;
let wasOnline: boolean;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(original));
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  registerStepUpHandler(null);
  clearCsrfToken();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  onlineManager.setOnline(wasOnline);
});

function Provider({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function mount(mutationCache?: MutationCache) {
  client = new QueryClient({ mutationCache });
  client.setQueryData(rosterKey, roster);
  return renderHook(useActions, { wrapper: Provider }).result;
}

function transport(csrfReplies: Array<Response | Promise<Response>>, writeReplies: Array<Response | Promise<Response>>) {
  const csrf = vi.fn(async () => {
    const reply = csrfReplies.shift();
    if (!reply) throw new Error("Unexpected token request");
    return reply;
  });
  const writes: Array<{ path: string; method: string; headers: Headers }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/api/csrf-token" && method === "GET") return csrf();
    if (!path.startsWith("/api/household/") || method === "GET") throw new Error(`Unexpected ${method} ${path}`);
    writes.push({ path, method, headers: new Headers(init?.headers) });
    const reply = writeReplies.shift();
    if (!reply) throw new Error("Unexpected household write");
    return reply;
  }));
  return { csrf, writes };
}

function submit(run: () => Promise<unknown>) {
  let outcome!: Promise<unknown>;
  act(() => { outcome = run().catch(error => error); });
  return outcome;
}

function reconnect() {
  onlineManager.setOnline(false);
  onlineManager.setOnline(true);
}

describe.each(actions)("$name dispatch protection", (action) => {
  it("remembers a disconnect across Query's mutation-cache preflight", async () => {
    const preflight = Promise.withResolvers<void>();
    const entered = vi.fn(() => preflight.promise);
    const { csrf, writes } = transport([], []);
    const result = mount(new MutationCache({ onMutate: entered }));
    const outcome = submit(() => action.submit(result.current));
    await waitFor(() => expect(entered).toHaveBeenCalledTimes(1));
    await act(async () => {
      reconnect();
      preflight.resolve();
      expect(await outcome).toBeInstanceOf(HouseholdActionOfflineError);
    });
    expect(csrf).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(client.getQueryData(rosterKey)).toEqual(roster);
  });

  it("does not send after a disconnect and reconnect during the first CSRF request", async () => {
    const first = Promise.withResolvers<Response>();
    const { csrf, writes } = transport([first.promise], []);
    const result = mount();
    const outcome = submit(() => action.submit(result.current));
    await waitFor(() => expect(csrf).toHaveBeenCalledTimes(1));
    await act(async () => {
      reconnect();
      first.resolve(token("first"));
      expect(await outcome).toBeInstanceOf(HouseholdActionOfflineError);
    });
    expect(writes).toEqual([]);
    expect(client.getQueryData(rosterKey)).toEqual(roster);
  });

  it("does not redo a CSRF-rejected write after a disconnect during the replacement token request", async () => {
    const replacement = Promise.withResolvers<Response>();
    const { csrf, writes } = transport([token("initial"), replacement.promise], [refused(403, "CSRF_INVALID")]);
    const result = mount();
    const outcome = submit(() => action.submit(result.current));
    await waitFor(() => expect(csrf).toHaveBeenCalledTimes(2));
    expect(writes).toHaveLength(1);
    await act(async () => {
      reconnect();
      replacement.resolve(token("replacement"));
      expect(await outcome).toBeInstanceOf(HouseholdActionOfflineError);
    });
    expect(writes).toHaveLength(1);
    expect(writes[0].headers.get("X-CSRF-Token")).toBe("initial");
    expect(client.getQueryData(rosterKey)).toEqual(roster);
  });

  it("does not redo a step-up-rejected write after reconnect and successful verification", async () => {
    const verification = Promise.withResolvers<boolean>();
    const stepUp = vi.fn(() => verification.promise);
    registerStepUpHandler(stepUp);
    const { writes } = transport([token("initial")], [refused(401, "STEP_UP_REQUIRED")]);
    const result = mount();
    const outcome = submit(() => action.submit(result.current));
    await waitFor(() => expect(stepUp).toHaveBeenCalledOnce());
    await act(async () => {
      reconnect();
      verification.resolve(true);
      expect(await outcome).toBeInstanceOf(HouseholdActionOfflineError);
    });
    expect(writes).toHaveLength(1);
    expect(client.getQueryData(rosterKey)).toEqual(roster);
  });
});

it("checks the browser's live connectivity before sending even while Query still reports online", async () => {
  const first = Promise.withResolvers<Response>();
  const { csrf, writes } = transport([first.promise], []);
  const result = mount();
  const outcome = submit(() => actions[0].submit(result.current));
  await waitFor(() => expect(csrf).toHaveBeenCalledOnce());
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  expect(onlineManager.isOnline()).toBe(true);
  await act(async () => {
    first.resolve(token("initial"));
    expect(await outcome).toBeInstanceOf(HouseholdActionOfflineError);
  });
  expect(writes).toEqual([]);
});

it("releases the connectivity listener when the admitted session retires during preflight", async () => {
  const preflight = Promise.withResolvers<void>();
  const { writes } = transport([], []);
  const result = mount(new MutationCache({ onMutate: () => preflight.promise }));
  const addListener = vi.spyOn(window, "addEventListener");
  const removeListener = vi.spyOn(window, "removeEventListener");
  const outcome = submit(() => actions[0].submit(result.current));
  const offlineListener = addListener.mock.calls.find(([type]) => type === "offline")?.[1];
  expect(offlineListener).toBeDefined();
  await act(async () => {
    activateOperationLifetime(createOperationLifetime({ ...original, subject: "other-actor" }));
    expect(removeListener).toHaveBeenCalledWith("offline", offlineListener);
    preflight.resolve();
    expect(await outcome).toBeInstanceOf(StaleOperationError);
  });
  expect(writes).toEqual([]);
});

it("accepts a successful response to a request that was already sent before the disconnect", async () => {
  const response = Promise.withResolvers<Response>();
  const { writes } = transport([token("initial")], [response.promise]);
  const result = mount();
  const outcome = submit(() => actions[0].submit(result.current));
  await waitFor(() => expect(writes).toHaveLength(1));
  await act(async () => {
    onlineManager.setOnline(false);
    response.resolve(new Response(null, { status: 204 }));
    expect(await outcome).toBeUndefined();
  });
  expect(client.getQueryData(rosterKey)).toEqual([roster[0], { ...roster[1], role: "view_only" }]);
  expect(writes).toHaveLength(1);
});

it("awaits hook callbacks and exposes the original variables to per-call callbacks", async () => {
  client = new QueryClient();
  const finished = Promise.withResolvers<void>();
  const onSuccess = vi.fn(() => finished.promise);
  const onCallSuccess = vi.fn();
  const prepared = { changed: true };
  const { result } = renderHook(() => useHouseholdActionMutation({
    mutationFn: async (value: string) => value.length,
    onMutate: () => prepared,
    onSuccess,
  }), { wrapper: Provider });
  const outcome = submit(() => result.current.mutateAsync("value", { onSuccess: onCallSuccess }));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledWith(5, "value", prepared, expect.any(Object)));
  expect(result.current.isPending).toBe(true);
  expect(result.current.variables).toBe("value");
  expect(onCallSuccess).not.toHaveBeenCalled();

  await act(async () => {
    finished.resolve();
    expect(await outcome).toBe(5);
  });
  expect(onCallSuccess).toHaveBeenCalledWith(5, "value", prepared, expect.any(Object));
});

it.each(["guarded mutation", "ordinary apiCall"] as const)("completes online CSRF and step-up retries for a %s", async (caller) => {
  const stepUp = vi.fn(async () => true);
  registerStepUpHandler(stepUp);
  const { csrf, writes } = transport([token("initial"), token("replacement")], [
    refused(403, "CSRF_INVALID"), refused(401, "STEP_UP_REQUIRED"), new Response(null, { status: 204 }),
  ]);
  const result = mount();
  const outcome = submit(() => caller === "guarded mutation"
    ? actions[0].submit(result.current)
    : apiCall(rolePath, { method: "PUT", body: JSON.stringify({ role: "view_only" }) }));
  await act(async () => { expect(await outcome).toBeUndefined(); });
  expect(csrf).toHaveBeenCalledTimes(2);
  expect(stepUp).toHaveBeenCalledOnce();
  expect(writes.map(({ method, path, headers }) => ({
    method, path, token: headers.get("X-CSRF-Token"), subject: headers.get("X-Capital-Subject"),
  }))).toEqual(["initial", "replacement", "replacement"].map(value => ({
    method: "PUT", path: `/api${rolePath}`, token: value, subject: original.subject,
  })));
});

it("reports explicit refusals before awaiting a replacement token or step-up", async () => {
  const replacement = Promise.withResolvers<Response>();
  const verification = Promise.withResolvers<boolean>();
  const stepUp = vi.fn(() => verification.promise);
  registerStepUpHandler(stepUp);
  const { csrf, writes } = transport([token("initial"), replacement.promise], [
    refused(403, "CSRF_INVALID"), refused(401, "STEP_UP_REQUIRED"), new Response(null, { status: 204 }),
  ]);
  const beforeSend = vi.fn<(phase: "send" | "refused") => void>();
  const outcome = apiCall(rolePath, { method: "PUT" }, true, false, undefined, beforeSend);

  await waitFor(() => expect(csrf).toHaveBeenCalledTimes(2));
  expect(beforeSend.mock.calls.flat()).toEqual(["send", "refused"]);
  expect(writes).toHaveLength(1);
  replacement.resolve(token("replacement"));
  await waitFor(() => expect(stepUp).toHaveBeenCalledOnce());
  expect(beforeSend.mock.calls.flat()).toEqual(["send", "refused", "send", "refused"]);
  expect(writes).toHaveLength(2);

  verification.resolve(true);
  await expect(outcome).resolves.toBeUndefined();
  expect(beforeSend.mock.calls.flat()).toEqual(["send", "refused", "send", "refused", "send"]);
  expect(writes).toHaveLength(3);
});
