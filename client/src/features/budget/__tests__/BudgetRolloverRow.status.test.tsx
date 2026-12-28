import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RotateCcw } from "lucide-react";
import { householdPreferencesKey, useIsHouseholdRolloverOn } from "@/hooks/useHouseholdPreferences";
import { clearCsrfToken } from "@/lib/csrf";
import { BudgetRolloverRow } from "../components/BudgetRolloverRow";
import { useBudgetRolloverSave } from "../hooks/useBudgetRolloverSave";
import type { BudgetCategory } from "../types";

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const preferencesUrl = "/api/settings/preferences";
const budgetUrl = "/api/budgets/budget-1";
const unknown = "Household rollover status is unavailable.";
const off = /Rollover is off for your household/;
const effect = /money left over adds to next month's budget/;
const item: BudgetCategory = {
  id: "groceries", name: "Groceries", icon: RotateCcw, budget: 500, actual: 350, remaining: 150,
  rolloverEnabled: true, rolloverBudgetId: "budget-1",
};
const success = (preferences: unknown) => Response.json({ success: true, data: { preferences } });
const toggle = () => screen.getByRole("switch", { name: "Rollover unused budget" });

let client: QueryClient;
let wasOnline: boolean;

function mount(replies: Array<Response | Promise<Response>>, category = item, budgetReply?: Promise<Response>) {
  const onSave = vi.fn(async () => true);
  const fetcher = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    if (budgetReply && url === budgetUrl && init?.method === "PUT") return budgetReply;
    if (budgetReply && url === "/api/csrf-token") return Response.json({ csrfToken: "budget-test-token" });
    if (url !== preferencesUrl || (init?.method ?? "GET") !== "GET") throw new Error("Unexpected request");
    const reply = replies.shift();
    if (!reply) throw new Error("Unexpected preferences read");
    return reply;
  });
  vi.stubGlobal("fetch", fetcher);
  function Detail({ enabled }: { enabled: boolean }) {
    const isHouseholdRolloverOn = useIsHouseholdRolloverOn(enabled);
    const saveRollover = useBudgetRolloverSave();
    if (!enabled) return null;
    return <BudgetRolloverRow item={category} isHouseholdRolloverOn={isHouseholdRolloverOn} onSave={budgetReply ? saveRollover : onSave} />;
  }
  const tree = (show: boolean, enabled = true) => <QueryClientProvider client={client}>
    {show && <Detail enabled={enabled} />}
  </QueryClientProvider>;
  const view = render(tree(true));
  const remountDetail = () => {
    view.rerender(tree(false));
    view.rerender(tree(true));
  };
  return { fetcher, onSave, remountDetail, setDetailEnabled: (enabled: boolean) => view.rerender(tree(true, enabled)) };
}

function expectUnknown() {
  expect(screen.getByRole("status")).toHaveTextContent(unknown);
  expect(toggle()).toHaveAccessibleDescription(new RegExp(unknown));
  expect(screen.queryByText(off)).not.toBeInTheDocument();
  expect(screen.queryByText(effect)).not.toBeInTheDocument();
}

describe("budget detail household rollover status", () => {
  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  });

  afterEach(() => {
    cleanup();
    client.clear();
    clearCsrfToken();
    onlineManager.setOnline(wasOnline);
    vi.unstubAllGlobals();
  });

  it.each([
    { name: "true", preferences: { autoRolloverBudget: true }, guidance: effect },
    { name: "false", preferences: { autoRolloverBudget: false }, guidance: off },
    { name: "no preference row", preferences: null, guidance: off },
    { name: "a null rollover flag", preferences: { autoRolloverBudget: null }, guidance: off },
  ])("shows confirmed guidance for $name and keeps the budget's own flag", async ({ preferences, guidance }) => {
    const { fetcher, onSave } = mount([success(preferences)]);
    expect(await screen.findByText(guidance)).toBeVisible();
    expect(toggle()).toBeChecked();
    expect(toggle()).toHaveAccessibleDescription(guidance);
    expect(screen.queryByText(unknown, { exact: false })).not.toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each([
    { name: "a failed GET", response: () => new Response(null, { status: 503 }) },
    { name: "an unsuccessful envelope", response: () => Response.json({ success: false, data: { preferences: null } }) },
    { name: "an absent preference", response: () => Response.json({ success: true, data: {} }) },
    { name: "an absent rollover flag", response: () => success({}) },
    { name: "a malformed rollover flag", response: () => success({ autoRolloverBudget: "false" }) },
  ])("shows unknown after $name until a successful retry", async ({ response }) => {
    const retry = Promise.withResolvers<Response>();
    const { fetcher, onSave } = mount([response(), retry.promise]);
    await waitFor(() => expect(client.getQueryState(householdPreferencesKey)?.status).toBe("error"));
    expectUnknown();

    await act(async () => { void client.refetchQueries({ queryKey: householdPreferencesKey, exact: true }); });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expectUnknown();
    await act(async () => { retry.resolve(success({ autoRolloverBudget: true })); });
    expect(await screen.findByText(effect)).toBeVisible();
    expect(onSave).not.toHaveBeenCalled();
  });

  it("withholds cached guidance offline, through a paused refresh and a failed read, then recovers", async () => {
    const refresh = Promise.withResolvers<Response>();
    const initial = { autoRolloverBudget: false };
    const { fetcher, onSave } = mount([success(initial), refresh.promise, success({ autoRolloverBudget: true })]);
    expect(await screen.findByText(off)).toBeVisible();
    await act(async () => { onlineManager.setOnline(false); });
    expectUnknown();
    expect(client.getQueryState(householdPreferencesKey)?.fetchStatus).toBe("idle");
    await act(async () => { void client.invalidateQueries({ queryKey: householdPreferencesKey }); });
    expect(client.getQueryState(householdPreferencesKey)?.fetchStatus).toBe("paused");
    expectUnknown();
    expect(fetcher).toHaveBeenCalledOnce();

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expectUnknown();
    await act(async () => { refresh.resolve(new Response(null, { status: 503 })); });
    await waitFor(() => expect(client.getQueryState(householdPreferencesKey)?.status).toBe("error"));
    expect(client.getQueryData(householdPreferencesKey)).toEqual(initial);
    expectUnknown();

    await act(async () => { await client.refetchQueries({ queryKey: householdPreferencesKey, exact: true }); });
    expect(await screen.findByText(effect)).toBeVisible();
    expect(fetcher).toHaveBeenCalledTimes(3);
    expect(onSave).not.toHaveBeenCalled();
  });

  it.each([false, true])("withholds an idle cached read while a budget PUT resumes (remount: %s)", async remount => {
    const put = Promise.withResolvers<Response>();
    const refresh = Promise.withResolvers<Response>();
    const cached = { autoRolloverBudget: false };
    const { fetcher, remountDetail } = mount([success(cached), refresh.promise], item, put.promise);
    const reads = () => fetcher.mock.calls.filter(([url]) => url === preferencesUrl);
    const writes = () => fetcher.mock.calls.filter(([url, init]) => url === budgetUrl && init?.method === "PUT");
    expect(await screen.findByText(off)).toBeVisible();

    await act(async () => { onlineManager.setOnline(false); });
    expectUnknown();
    await userEvent.setup().click(toggle());
    await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.isPaused).toBe(true));
    expect(reads()).toHaveLength(1);
    expect(writes()).toHaveLength(0);

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(client.getMutationCache().getAll()[0]?.state.status).toBe("pending");
    expect(client.getQueryState(householdPreferencesKey)?.fetchStatus).toBe("idle");
    expect(client.getQueryData(householdPreferencesKey)).toEqual(cached);
    expect(reads()).toHaveLength(1);
    expectUnknown();
    if (remount) {
      remountDetail();
      expectUnknown();
      expect(reads()).toHaveLength(1);
    }

    // A shared settings cache write is not the reconnect GET.
    await act(async () => { client.setQueryData(householdPreferencesKey, { autoRolloverBudget: true }); });
    expectUnknown();
    await act(async () => {
      put.resolve(Response.json({ success: true, data: { id: "budget-1", name: "Groceries", rolloverEnabled: false } }));
    });
    await waitFor(() => expect(reads()).toHaveLength(2));
    expectUnknown();
    await act(async () => { refresh.resolve(success({ autoRolloverBudget: true })); });
    expect(await screen.findByText(effect)).toBeVisible();
    expect(writes()).toHaveLength(1);
  });

  it("fetches a fresh preference when the detail reopens after missing reconnect while disabled", async () => {
    const refresh = Promise.withResolvers<Response>();
    const cached = { autoRolloverBudget: false };
    const { fetcher, setDetailEnabled } = mount([success(cached), refresh.promise]);
    expect(await screen.findByText(off)).toBeVisible();

    setDetailEnabled(false);
    await act(async () => { onlineManager.setOnline(false); });
    await act(async () => { onlineManager.setOnline(true); });
    expect(fetcher).toHaveBeenCalledOnce();
    expect(client.getQueryData(householdPreferencesKey)).toEqual(cached);

    setDetailEnabled(true);
    expectUnknown();
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await act(async () => { refresh.resolve(success({ autoRolloverBudget: true })); });
    expect(await screen.findByText(effect)).toBeVisible();
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("replaces a GET started before disconnect just once (fresh GET fails: %s)", async fails => {
    const older = Promise.withResolvers<Response>();
    const refresh = Promise.withResolvers<Response>();
    const { fetcher } = mount([success({ autoRolloverBudget: false }), older.promise, refresh.promise]);
    expect(await screen.findByText(off)).toBeVisible();
    await act(async () => { void client.refetchQueries({ queryKey: householdPreferencesKey, exact: true }); });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    await act(async () => { onlineManager.setOnline(false); });
    await act(async () => { onlineManager.setOnline(true); });
    expectUnknown();
    expect(fetcher).toHaveBeenCalledTimes(2);

    const beforeReconnect = { autoRolloverBudget: true };
    await act(async () => { older.resolve(success(beforeReconnect)); });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(3));
    expect(client.getQueryData(householdPreferencesKey)).toEqual(beforeReconnect);
    expectUnknown();
    await act(async () => { refresh.resolve(fails ? new Response(null, { status: 503 }) : success(null)); });
    if (fails) {
      await waitFor(() => expect(client.getQueryState(householdPreferencesKey)?.status).toBe("error"));
      expectUnknown();
    } else {
      expect(await screen.findByText(off)).toBeVisible();
    }
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("can turn off rollover for a withheld category budget while the household status is unknown", async () => {
    const reason = "Turn off rollover for this budget to restore the missing limit.";
    const { onSave } = mount([new Response(null, { status: 503 })], {
      ...item, coverage: "unavailable", budget: null, rolloverWithheldReason: reason,
    });
    await waitFor(() => expect(client.getQueryState(householdPreferencesKey)?.status).toBe("error"));
    expectUnknown();
    expect(toggle()).toHaveAccessibleDescription(new RegExp(reason));
    expect(toggle()).toBeEnabled();
    expect(toggle()).toBeChecked();
    await userEvent.setup().click(toggle());
    await waitFor(() => expect(toggle()).not.toBeChecked());
    expect(onSave).toHaveBeenCalledExactlyOnceWith("budget-1", false);
  });

  it("explains the missing category budget while household rollover is unknown", async () => {
    mount([new Response(null, { status: 503 })], {
      ...item, budget: null, rolloverBudgetId: undefined, rolloverEnabled: undefined,
    });
    await waitFor(() => expect(client.getQueryState(householdPreferencesKey)?.status).toBe("error"));
    expectUnknown();
    expect(toggle()).toBeDisabled();
    expect(toggle()).toHaveAccessibleDescription(/Set a budget for this category first/);
    expect(toggle()).not.toHaveAccessibleDescription(/This switch controls rollover/);
  });
});
