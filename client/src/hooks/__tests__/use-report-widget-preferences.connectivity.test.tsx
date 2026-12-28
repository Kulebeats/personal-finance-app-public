/** @vitest-environment jsdom */
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/api";
import {
  activateOperationLifetime, createOperationLifetime, retireOperationLifetime,
} from "@/lib/operation-lifetime";
import type { ReportWidgetPreferences, ReportWidgetPreferencesPatch } from "@shared/reports";
import { HouseholdActionOfflineError } from "../household-action-online";
import {
  useResetReportWidgetPreferences, useUpdateReportWidgetPreferences, useWidgetChartType,
} from "../use-report-widget-preferences";
import { serverResetDefaultsFixture } from "./report-widget-defaults.fixture";

const key = ["settings", "report-widgets"] as const;
const patchPath = "/api/settings/report-widgets";
const resetPath = `${patchPath}/reset`;
const identity = { subject: "report-owner", household: "report-household" };
const baseline: ReportWidgetPreferences = {
  ...serverResetDefaultsFixture,
  coreWidgets: {
    ...serverResetDefaultsFixture.coreWidgets,
    summaryCards: { ...serverResetDefaultsFixture.coreWidgets.summaryCards, order: 20 },
  },
};
const firstPatch = { hasCompletedWidgetSetup: true };
const firstAccepted = { ...baseline, ...firstPatch };
const secondPatch = { optionalWidgets: { monthlyTrends: { order: 8 } } };
const secondAccepted = {
  ...firstAccepted,
  optionalWidgets: {
    ...firstAccepted.optionalWidgets,
    monthlyTrends: { ...firstAccepted.optionalWidgets.monthlyTrends, order: 8 },
  },
};
const resetAccepted = { ...serverResetDefaultsFixture, ...firstPatch };
const ack = (preferences: ReportWidgetPreferences) => Response.json({ success: true, data: { preferences } });
const csrf = () => Response.json({ csrfToken: "fixture-csrf" });

type Write = { path: string; method: string | undefined; body: unknown; headers: Headers };

function fixture(
  respond: (write: Write) => Response | Promise<Response>,
  fetchToken: () => Response | Promise<Response> = csrf,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  client.setQueryData(key, baseline);
  const writes: Write[] = [];
  const token = vi.fn(fetchToken);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/csrf-token") return token();
    if (path !== patchPath && path !== resetPath) throw new Error(`Unexpected report fixture request: ${path}`);
    const write = { path, method: init?.method, body: JSON.parse(String(init?.body)), headers: new Headers(init?.headers) };
    writes.push(write);
    return respond(write);
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  const patch = renderHook(useUpdateReportWidgetPreferences, { wrapper });
  const reset = renderHook(useResetReportWidgetPreferences, { wrapper });
  return { client, patch, reset, token, writes, wrapper };
}

function watch(promise: Promise<unknown>) {
  const success = vi.fn();
  const failure = vi.fn();
  void promise.then(success, failure);
  return { success, failure };
}

function expectWrite(write: Write, method: "PATCH" | "POST", body: unknown) {
  expect(write).toMatchObject({ path: method === "PATCH" ? patchPath : resetPath, method, body });
  expect(write.headers.get("x-capital-subject")).toBe(identity.subject);
  expect(write.headers.get("x-capital-household")).toBe(identity.household);
  expect(write.headers.get("x-csrf-token")).toBe("fixture-csrf");
}

beforeEach(() => {
  onlineManager.setOnline(true);
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(identity));
});

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  clearCsrfToken();
  onlineManager.setOnline(true);
  if (vi.isFakeTimers()) {
    vi.clearAllTimers();
    vi.useRealTimers();
  }
  vi.unstubAllGlobals();
});

it.each(["PATCH", "POST"] as const)("refuses offline %s without dispatch on reconnect", async (method) => {
  const accepted = method === "PATCH" ? firstAccepted : serverResetDefaultsFixture;
  const { client, patch, reset, token, writes } = fixture(() => ack(accepted));
  const submit = () => method === "PATCH"
    ? patch.result.current.mutateAsync(firstPatch)
    : reset.result.current.mutateAsync();

  act(() => onlineManager.setOnline(false));
  let offline!: ReturnType<typeof watch>;
  act(() => { offline = watch(submit()); });
  await waitFor(() => expect(offline.failure).toHaveBeenCalledWith(expect.any(HouseholdActionOfflineError)));
  expect(offline.success).not.toHaveBeenCalled();
  expect(client.getMutationCache().getAll().some(mutation => mutation.state.isPaused)).toBe(false);
  expect(client.getQueryData(key)).toEqual(baseline);

  await act(async () => { onlineManager.setOnline(true); });
  expect(token).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  await act(async () => { await expect(submit()).resolves.toEqual(accepted); });
  expect(writes).toHaveLength(1);
  expectWrite(writes[0], method, method === "PATCH" ? firstPatch : {});
  expect(client.getQueryData(key)).toEqual(accepted);
});

it.each(["PATCH", "POST"] as const)("retires %s if the connection drops while CSRF is pending", async (method) => {
  const held = Promise.withResolvers<Response>();
  const accepted = method === "PATCH" ? firstAccepted : serverResetDefaultsFixture;
  const { client, patch, reset, token, writes } = fixture(() => ack(accepted), () => held.promise);
  const submit = () => method === "PATCH"
    ? patch.result.current.mutateAsync(firstPatch)
    : reset.result.current.mutateAsync();

  let waiting!: ReturnType<typeof watch>;
  act(() => { waiting = watch(submit()); });
  await waitFor(() => expect(token).toHaveBeenCalledOnce());
  act(() => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  held.resolve(csrf());
  await waitFor(() => expect(waiting.failure).toHaveBeenCalledWith(expect.any(HouseholdActionOfflineError)));
  expect(waiting.success).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  expect(client.getQueryData(key)).toEqual(baseline);

  await act(async () => { await expect(submit()).resolves.toEqual(accepted); });
  expect(writes).toHaveLength(1);
  expectWrite(writes[0], method, method === "PATCH" ? firstPatch : {});
  expect(client.getQueryData(key)).toEqual(accepted);
});

it.each(["PATCH", "POST"] as const)("retires a second %s waiting behind an in-flight PATCH across reconnect", async (method) => {
  const first = Promise.withResolvers<Response>();
  const laterAccepted = method === "PATCH" ? secondAccepted : resetAccepted;
  const respond = vi.fn((_write: Write): Response | Promise<Response> => ack(laterAccepted))
    .mockReturnValueOnce(first.promise);
  const { client, patch, reset, writes, wrapper } = fixture(respond);
  const otherPatch = renderHook(useUpdateReportWidgetPreferences, { wrapper });
  const submitSecond = () => method === "PATCH"
    ? otherPatch.result.current.mutateAsync(secondPatch)
    : reset.result.current.mutateAsync();

  let sent!: ReturnType<typeof watch>;
  act(() => { sent = watch(patch.result.current.mutateAsync(firstPatch)); });
  await waitFor(() => expect(writes).toHaveLength(1));
  let queued!: ReturnType<typeof watch>;
  act(() => { queued = watch(submitSecond()); });
  await waitFor(() => {
    expect(client.getMutationCache().getAll().map(mutation => mutation.state.isPaused)).toEqual([false, true]);
  });
  expect(client.getQueryData(key)).toEqual(baseline);

  act(() => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  first.resolve(ack(firstAccepted));
  await waitFor(() => expect(sent.success).toHaveBeenCalledWith(firstAccepted));
  await waitFor(() => expect(queued.failure).toHaveBeenCalledWith(expect.any(HouseholdActionOfflineError)));
  expect(queued.success).not.toHaveBeenCalled();
  expect(writes).toHaveLength(1);
  expectWrite(writes[0], "PATCH", firstPatch);
  expect(client.getQueryData(key)).toEqual(firstAccepted);

  await act(async () => { await expect(submitSecond()).resolves.toEqual(laterAccepted); });
  expect(writes).toHaveLength(2);
  expectWrite(writes[1], method, method === "PATCH" ? secondPatch : {});
  expect(client.getQueryData(key)).toEqual(laterAccepted);
});

it("serializes online PATCHes across instances and freezes the second body before waiting", async () => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const respond = vi.fn((_write: Write): Promise<Response> => second.promise).mockReturnValueOnce(first.promise);
  const { client, patch, writes, wrapper } = fixture(respond);
  const other = renderHook(useUpdateReportWidgetPreferences, { wrapper });
  const draft: ReportWidgetPreferencesPatch = { optionalWidgets: { monthlyTrends: { order: 8 } } };
  let sent!: ReturnType<typeof watch>;
  let queued!: ReturnType<typeof watch>;

  act(() => { sent = watch(patch.result.current.mutateAsync(firstPatch)); });
  await waitFor(() => expect(writes).toHaveLength(1));
  act(() => { queued = watch(other.result.current.mutateAsync(draft)); });
  draft.optionalWidgets!.monthlyTrends.order = 17;
  expect(writes).toHaveLength(1);
  first.resolve(ack(firstAccepted));
  await waitFor(() => {
    expect(writes).toHaveLength(2);
    expect(sent.success).toHaveBeenCalledWith(firstAccepted);
  });
  expectWrite(writes[1], "PATCH", secondPatch);
  expect(client.getQueryData(key)).toEqual(firstAccepted);
  second.resolve(ack(secondAccepted));
  await waitFor(() => expect(queued.success).toHaveBeenCalledWith(secondAccepted));
  expect(client.getQueryData(key)).toEqual(secondAccepted);
});

it("does not send a debounced chart selection after an intervening disconnect", async () => {
  vi.useFakeTimers();
  const accepted = {
    ...baseline,
    optionalWidgets: {
      ...baseline.optionalWidgets,
      monthlyTrends: { ...baseline.optionalWidgets.monthlyTrends, chartType: "line" },
    },
  };
  const { client, token, writes, wrapper } = fixture(() => ack(accepted));
  const chart = renderHook(() => useWidgetChartType("optionalWidgets", "monthlyTrends"), { wrapper });
  expect(client.getQueryData<ReportWidgetPreferences>(key)?.optionalWidgets.monthlyTrends.chartType).toBe("bar");
  act(() => {
    chart.result.current.setChartType("line");
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
  });
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(token).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
  expect(client.getQueryData(key)).toEqual(baseline);

  act(() => chart.result.current.setChartType("line"));
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(writes).toHaveLength(1);
  expectWrite(writes[0], "PATCH", { optionalWidgets: { monthlyTrends: { chartType: "line" } } });
  expect(client.getQueryData(key)).toEqual(accepted);
  expect(client.getQueryData<ReportWidgetPreferences>(key)?.optionalWidgets.monthlyTrends.chartType).toBe("line");
});
