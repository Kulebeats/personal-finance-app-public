/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { MutationCache, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { useDashboardWidgets } from "../useDashboardWidgets";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: toasts }));

const identity = { subject: "dashboard-test-user", household: "dashboard-test-household" };
const endpoint = "/api/settings/display";
const displayKey = ["displaySettings"] as const;
const initial = {
  userId: identity.subject, dashboardWidgets: null, theme: "light", currency: "ZMW", locale: null,
  timezone: null, numberFormat: null, dateFormat: null, currencyPosition: null, firstDayOfWeek: null,
  viewMode: null, createdAt: null, updatedAt: null,
};
const acknowledge = (settings: unknown) => Response.json({ success: true, data: { settings } });
const tokenResponse = (csrfToken = "dashboard-token") => Response.json({ csrfToken });
const csrfDiagnostic = "Private dashboard CSRF diagnostic";
const csrfRefusal = () => Response.json({ success: false, error: { code: "CSRF_INVALID", message: csrfDiagnostic } }, { status: 403 });
const csrfUnavailable = () => Response.json({ error: { message: csrfDiagnostic } }, { status: 503 });
const offlineNotice = "Reconnect, then choose Retry Save to save your dashboard changes.";
const unconfirmedNotice = "We couldn’t confirm your dashboard changes. Choose Retry Save to try again.";

type LayoutPatch = { dashboardWidgets: { version: number; widgets: ReturnType<typeof useDashboardWidgets>["widgets"] } };
type Write = { body: LayoutPatch; headers: Headers };
let client: QueryClient | undefined;
let previousOnline: boolean;

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(identity));
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  onlineManager.setOnline(previousOnline);
  clearCsrfToken();
  if (vi.isFakeTimers()) {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const advance = async (ms: number) => {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
};

async function setup(mutationCache = new MutationCache()) {
  const queryClient = new QueryClient({ mutationCache, defaultOptions: {
    queries: { retry: false, staleTime: Infinity }, mutations: { retry: false },
  } });
  client = queryClient;
  const writes: Write[] = [];
  const token = vi.fn((): Response | Promise<Response> => tokenResponse());
  const put = vi.fn((body: LayoutPatch): Response | Promise<Response> => acknowledge({ ...initial, ...body }));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    if (path === "/api/csrf-token" && method === "GET") return token();
    if (path === endpoint && method === "GET") return acknowledge(initial);
    if (path !== endpoint || method !== "PUT") throw new Error(`Unexpected fixture request ${method} ${path}`);
    const body = JSON.parse(String(init?.body)) as LayoutPatch;
    writes.push({ body, headers: new Headers(init?.headers) });
    return put(body);
  });

  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(useDashboardWidgets, { wrapper });
  await waitFor(() => expect(result.current.isLoading).toBe(false));
  expect(queryClient.getQueryData(displayKey)).toEqual(initial);
  expect(writes).toEqual([]);
  vi.useFakeTimers();
  return { result, queryClient, writes, token, put };
}

type Fixture = Awaited<ReturnType<typeof setup>>;

function expectRefused({ queryClient, result, writes }: Fixture, previouslySent = 0, notice = offlineNotice) {
  expect(result.current.saveStatus).toBe("error");
  expect(result.current.isDirty).toBe(true);
  expect(result.current.saveError).toBe(notice);
  expect(result.current.saveError).not.toContain(csrfDiagnostic);
  expect(queryClient.getQueryData(displayKey)).toEqual(initial);
  expect(queryClient.getMutationCache().getAll().some(mutation => mutation.state.isPaused)).toBe(false);
  expect(writes).toHaveLength(previouslySent);
  expect(toasts.success).not.toHaveBeenCalled();
}

function expectSignedWrite(write: Write, body: LayoutPatch, token = "dashboard-token") {
  expect(write.body).toEqual(body);
  expect(write.headers.get("x-capital-subject")).toBe(identity.subject);
  expect(write.headers.get("x-capital-household")).toBe(identity.household);
  expect(write.headers.get("x-csrf-token")).toBe(token);
}

async function retryDraft(fixture: Fixture, previouslySent = 0, token?: string) {
  const { result, queryClient, writes } = fixture;
  const widgets = result.current.widgets.map(widget => ({ ...widget }));
  act(() => {
    result.current.retrySave();
    result.current.retrySave();
  });
  await advance(1000);
  expect(writes).toHaveLength(previouslySent + 1);
  const body = { dashboardWidgets: { version: 1, widgets } };
  expectSignedWrite(writes[previouslySent], body, token);
  expect(queryClient.getQueryData(displayKey)).toEqual({ ...initial, ...body });
  expect(result.current.saveStatus).toBe("saved");
  expect(result.current.isDirty).toBe(false);
  expect(result.current.saveError).toBeNull();
  expect(toasts.success).toHaveBeenCalledTimes(1);
  expect(toasts.success).toHaveBeenCalledWith("Dashboard layout saved");
}

async function retryLatest(fixture: Fixture, previouslySent = 0, token?: string) {
  const { result } = fixture;
  act(() => result.current.toggleWidget("goals"));
  await advance(1000);
  expectRefused(fixture, previouslySent);
  expect(result.current.widgets.find(widget => widget.id === "accounts")?.enabled).toBe(false);
  expect(result.current.widgets.find(widget => widget.id === "goals")?.enabled).toBe(false);
  await retryDraft(fixture, previouslySent, token);
}

it.each(["when edited offline", "when the connection drops during debounce"] as const)(
  "keeps an unsent draft %s until the user retries online",
  async origin => {
    const fixture = await setup();
    const { result, token } = fixture;
    if (origin === "when edited offline") act(() => onlineManager.setOnline(false));
    act(() => result.current.toggleWidget("accounts"));
    if (origin === "when the connection drops during debounce") {
      await advance(500);
      act(() => onlineManager.setOnline(false));
    }
    act(() => onlineManager.setOnline(true));
    await advance(2000);
    expectRefused(fixture);
    expect(token).not.toHaveBeenCalled();
    await retryLatest(fixture);
  },
);

it.each([false, true])("clears an edit reverted before any send (disconnect during debounce: %s)", async duringDebounce => {
  const fixture = await setup();
  const { result, token, writes } = fixture;
  const original = result.current.widgets;
  if (!duringDebounce) act(() => onlineManager.setOnline(false));
  act(() => result.current.toggleWidget("accounts"));
  if (duringDebounce) {
    await advance(500);
    act(() => onlineManager.setOnline(false));
  }
  expectRefused(fixture);

  act(() => result.current.toggleWidget("accounts"));
  expect(result.current.widgets).toEqual(original);
  expect(result.current.saveStatus).toBe("idle");
  expect(result.current.isDirty).toBe(false);
  expect(result.current.saveError).toBeNull();
  act(() => onlineManager.setOnline(true));
  act(() => result.current.retrySave());
  await advance(2000);
  expect(token).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it("clears a reverted edit when the first CSRF token request fails before the PUT", async () => {
  const fixture = await setup();
  const { result, queryClient, token, writes } = fixture;
  const original = result.current.widgets;
  token.mockReturnValueOnce(csrfUnavailable());
  act(() => result.current.toggleWidget("accounts"));
  await advance(1000);
  expect(token).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([]);
  expect(result.current.saveStatus).toBe("error");
  expect(result.current.isDirty).toBe(true);
  expect(result.current.saveError).toContain("Retry Save");
  expect(result.current.saveError).not.toContain(csrfDiagnostic);

  act(() => result.current.toggleWidget("accounts"));
  expect(result.current.widgets).toEqual(original);
  expect(result.current.saveStatus).toBe("idle");
  expect(result.current.isDirty).toBe(false);
  expect(result.current.saveError).toBeNull();
  act(() => result.current.retrySave());
  await advance(2000);
  expect(token).toHaveBeenCalledTimes(1);
  expect(writes).toEqual([]);
  expect(queryClient.getQueryData(displayKey)).toEqual(initial);
  expect(toasts.success).not.toHaveBeenCalled();
});

it("keeps a lost acknowledgement uncertain after reverting and a failed Retry token request", async () => {
  const fixture = await setup();
  const { result, token, put, writes } = fixture;
  const privateDiagnostic = "Private dashboard acknowledgement diagnostic";
  put.mockRejectedValueOnce(new TypeError(privateDiagnostic));
  const original = result.current.widgets;
  act(() => result.current.toggleWidget("accounts"));
  await advance(1000);
  expectRefused(fixture, 1, unconfirmedNotice);
  expect(result.current.saveError).not.toContain(privateDiagnostic);
  expect(token).toHaveBeenCalledTimes(1);
  expect(writes[0].body.dashboardWidgets.widgets.find(widget => widget.id === "accounts")?.enabled).toBe(false);

  act(() => result.current.toggleWidget("accounts"));
  await advance(2000);
  expect(result.current.widgets).toEqual(original);
  expectRefused(fixture, 1, unconfirmedNotice);

  clearCsrfToken();
  token.mockReturnValueOnce(csrfUnavailable());
  act(() => result.current.retrySave());
  await advance(1000);
  expect(token).toHaveBeenCalledTimes(2);
  expectRefused(fixture, 1, unconfirmedNotice);

  await retryDraft(fixture, 1);
  expect(token).toHaveBeenCalledTimes(3);
  expect(writes[1].body.dashboardWidgets.widgets).toEqual(original);
});

it("retires a save that crosses an offline cycle while TanStack mutation preflight is waiting", async () => {
  const gate = Promise.withResolvers<void>();
  const onMutate = vi.fn().mockReturnValueOnce(gate.promise);
  const fixture = await setup(new MutationCache({ onMutate }));
  const { result, token, writes } = fixture;
  act(() => result.current.toggleWidget("accounts"));
  await advance(1000);
  expect(onMutate).toHaveBeenCalledTimes(1);
  expect(token).not.toHaveBeenCalled();
  expect(writes).toEqual([]);

  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    gate.resolve();
  });
  await advance(1000);
  expectRefused(fixture);
  expect(token).not.toHaveBeenCalled();
  await retryLatest(fixture);
});

it("waits for the earlier PUT before letting the user Retry a newer offline edit", async () => {
  const earlier = Promise.withResolvers<Response>();
  const fixture = await setup();
  const { result, queryClient, put, writes } = fixture;
  put.mockReturnValueOnce(earlier.promise);
  act(() => result.current.toggleWidget("accounts"));
  await advance(1000);
  expect(writes).toHaveLength(1);
  expect(writes[0].body.dashboardWidgets.widgets.find(widget => widget.id === "goals")?.enabled).toBe(true);

  act(() => onlineManager.setOnline(false));
  act(() => result.current.toggleWidget("goals"));
  act(() => onlineManager.setOnline(true));
  expectRefused(fixture, 1);
  expect(result.current.retrySaveDisabled).toBe(true);
  expect(result.current.waitingToRetrySave).toBe(true);
  act(() => result.current.retrySave());
  await advance(1000);
  expect(writes).toHaveLength(1);

  const acknowledged = { ...initial, ...writes[0].body };
  await act(async () => { earlier.resolve(acknowledge(acknowledged)); });
  await advance(1000);
  expect(queryClient.getQueryData(displayKey)).toEqual(acknowledged);
  expect(writes).toHaveLength(1);
  expect(result.current.retrySaveDisabled).toBe(false);
  expect(result.current.waitingToRetrySave).toBe(false);
  expect(result.current.saveStatus).toBe("error");
  expect(result.current.isDirty).toBe(true);
  expect(result.current.widgets.find(widget => widget.id === "goals")?.enabled).toBe(false);
  expect(toasts.success).not.toHaveBeenCalled();

  await retryDraft(fixture, 1);
  expect(writes[1].body.dashboardWidgets.widgets.find(widget => widget.id === "goals")?.enabled).toBe(false);
});

it.each([false, true])("replays a CSRF refusal only if token replacement stays online (interrupted: %s)", async interrupted => {
  const replacement = Promise.withResolvers<Response>();
  const fixture = await setup();
  const { result, token, put, writes } = fixture;
  token.mockReturnValueOnce(tokenResponse()).mockReturnValueOnce(replacement.promise)
    .mockImplementation(() => tokenResponse("replacement-token"));
  put.mockReturnValueOnce(csrfRefusal());
  act(() => result.current.toggleWidget("accounts"));
  const original = { dashboardWidgets: { version: 1, widgets: result.current.widgets } };
  await advance(1000);
  expect(token).toHaveBeenCalledTimes(2);
  expect(writes).toHaveLength(1);
  expectSignedWrite(writes[0], original);

  await act(async () => {
    if (interrupted) {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    }
    replacement.resolve(tokenResponse("replacement-token"));
  });
  await advance(1000);
  if (interrupted) {
    expectRefused(fixture, 1);
    await retryLatest(fixture, 1, "replacement-token");
  } else {
    expect(writes).toHaveLength(2);
    expectSignedWrite(writes[1], original, "replacement-token");
    expect(result.current.saveStatus).toBe("saved");
    expect(result.current.isDirty).toBe(false);
    expect(token).toHaveBeenCalledTimes(2);
  }
});
