import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { SessionBoundary } from "@/components/session/SessionBoundary";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionProvider } from "@/contexts/SessionContext";
import type { GoalWire } from "@/features/goals/goalMoney";
import { goalKeys, type GoalWithProgress, type GoalsSummaryResponse } from "@/hooks/useGoals";
import { clearCsrfToken, type Account } from "@/lib/api";
import { retireOperationLifetime } from "@/lib/operation-lifetime";
import Goals from "@/pages/Goals";

vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/features/goals/components/GoalAccountsModal", () => ({ GoalAccountsModal: () => null }));
vi.mock("@/features/goals/components/GoalCreationWizard", () => ({ GoalCreationWizard: () => null }));
vi.mock("@/features/goals/components/GoalTransactionLinkModal", () => ({ GoalTransactionLinkModal: () => null }));
vi.mock("@/features/goals/components/GoalTransferModal", () => ({ GoalTransferModal: () => null }));

const ids = {
  subject: "11111111-1111-4111-8111-111111111111",
  household: "22222222-2222-4222-8222-222222222222",
  account: "33333333-3333-4333-8333-333333333333",
  goal: "44444444-4444-4444-8444-444444444444",
};
const session = {
  state: "ready",
  subject: { id: ids.subject, email: "synthetic@example.invalid", displayName: "Synthetic" },
  household: { id: ids.household, role: "member" },
};
const money = (amount: string) => ({ amount, currency: "USD" });
const account: Account = {
  id: ids.account, householdId: ids.household, name: "Synthetic brokerage", type: "investment",
  balance: "125.25", initialBalance: "125.25", currency: "USD", isAsset: true,
  isPrivate: false, isHidden: false, isArchived: false, displayOrder: 0,
  createdAt: "2026-10-01", updatedAt: "2026-10-01",
};
const original: GoalWire<GoalWithProgress> = {
  id: ids.goal, householdId: ids.household, name: "Retirement", type: "investment", goalType: "retirement",
  linkedAccountId: ids.account, progressSource: "holdings", progressAvailability: "available", currency: "USD",
  currentAmount: money("125.25"), targetAmount: money("500.00"), percentComplete: 25, remaining: 374.75,
  isArchived: false, isCompleted: false, status: "on_track",
  startDate: "2026-10-01", createdAt: "2026-10-01", updatedAt: "2026-10-01",
};
const updated = { ...original, currentAmount: money("150.25"), targetAmount: money("725.50") };
const summary: GoalsSummaryResponse = {
  saveUp: { total: 0, onTrack: 0, behind: 0, atRisk: 0, completed: 0, totalSaved: money("0"), totalTarget: money("0"), overallProgress: 0 },
  payDown: { total: 0, totalDebt: money("0"), totalPaid: money("0"), projectedInterest: money("0"), onTrack: 0, behind: 0 },
  recentActivity: [],
  upcomingMilestones: [],
};

const detailPath = "/api/goals/" + ids.goal;
const sessionPath = "/api/auth/session";
const ok = (data: unknown) => Response.json({ success: true, data });
const failure = (status: number, code: string) => Response.json({
  success: false, error: { code, message: "Synthetic goal detail read failure." },
}, { status });

function sharedRead(path: string) {
  if (path === "/api/settings/display") return ok({ settings: {
    userId: ids.subject, currency: "ZMW", theme: "light", timezone: "Africa/Lusaka", numberFormat: "US",
    dateFormat: "MM/DD/YYYY", firstDayOfWeek: "Sunday", viewMode: "comfortable",
  } });
  if (path === "/api/household/general") return ok({ household: {
    id: ids.household, name: "Synthetic household", currency: "ZMW", timeZone: "Africa/Lusaka",
  } });
  if (path === "/api/accounts") return ok([account]);
  if (path === "/api/goals/summary") return ok(summary);
  if (path === "/api/goals/available-funds" ||
      /^\/api\/goals\/[^/]+\/(assignments|transfers|activity|contributions|transactions)$/.test(path)) return ok([]);
}

function deferredResponse() {
  let resolve!: (response: Response) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<Response>((settle, fail) => { resolve = settle; reject = fail; });
  return { promise, resolve, reject };
}

function mount(goalId = ids.goal) {
  const location = memoryLocation({ path: "/goals/" + goalId });
  let client: QueryClient | undefined;
  function CaptureClient() {
    client = useQueryClient();
    return null;
  }
  const view = render(
    <Router hook={location.hook} searchHook={location.searchHook}>
      <TooltipProvider>
        <SessionProvider>
          <SessionBoundary>
            <CaptureClient />
            <Route path="/goals/:id" component={Goals} />
          </SessionBoundary>
        </SessionProvider>
      </TooltipProvider>
    </Router>,
  );
  return {
    ...view, navigate: location.navigate,
    getClient() {
      if (!client) throw new Error("The session query client is not ready");
      return client;
    },
  };
}

/** The goal dialogs have titles but no description; Radix warns once per opened dialog. */
function expectMissingDescriptions(count: number) {
  globalThis.expectConsoleMessage?.("warn", /Missing `Description` or `aria-describedby/, count);
}

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  clearCsrfToken();
  vi.unstubAllGlobals();
});

it.each([
  { status: 500, code: "INTERNAL_ERROR", priorTransient: false },
  { status: 403, code: "FORBIDDEN", priorTransient: false },
  { status: 500, code: "INTERNAL_ERROR", priorTransient: true },
])("withdraws the old goal after post-save $status (prior transient: $priorTransient)", async ({
  status, code, priorTransient,
}) => {
  expectMissingDescriptions(2);
  const user = userEvent.setup();
  const refresh = deferredResponse();
  const superseded = deferredResponse();
  const supersededRequest: { signal?: AbortSignal | null } = {};
  const sessionRecheck = deferredResponse();
  const recovery = deferredResponse();
  const requests: Array<{ path: string; method: string }> = [];
  const count = (path: string, method = "GET") => requests.filter(request => request.path === path && request.method === method).length;
  const supersededRead = priorTransient ? 3 : 2;
  const postSaveRead = supersededRead + 1;
  let saved = false;
  let nextDetail = refresh.promise;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const { pathname: path } = url;
    const method = init?.method ?? "GET";
    requests.push({ path, method });
    if (path === sessionPath) return count(sessionPath) === 1 ? ok(session) : sessionRecheck.promise;
    if (path === "/api/csrf-token") return Response.json({ csrfToken: "synthetic-goal-edit" });
    if (path === "/api/goals") {
      return ok(url.searchParams.get("type") === "pay_down" ? [] : [saved ? updated : original]);
    }
    const support = sharedRead(path);
    if (support) return support;
    if (path === detailPath && method === "PUT") {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-capital-subject")).toBe(ids.subject);
      expect(headers.get("x-capital-household")).toBe(ids.household);
      expect(headers.get("x-csrf-token")).toBe("synthetic-goal-edit");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        linkedAccountId: ids.account, targetAmount: money("725.5"),
      });
      saved = true;
      return ok(updated);
    }
    if (path === detailPath && method === "GET") {
      if (count(detailPath) === 1) return ok(original);
      if (priorTransient && count(detailPath) === 2) return failure(503, "INTERNAL_ERROR");
      if (count(detailPath) === supersededRead) {
        supersededRequest.signal = init?.signal;
        return superseded.promise;
      }
      return nextDetail;
    }
    throw new Error("Unexpected goal workflow request: " + method + " " + path);
  }));

  const view = mount();
  try {
    const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
    expect(await detail.findByText("$125.25", { exact: true })).toBeVisible();
    expect(detail.getByText("$500.00", { exact: true })).toBeVisible();
    if (priorTransient) {
      act(() => {
        void view.getClient().refetchQueries({ queryKey: goalKeys.detail(ids.goal), exact: true });
      });
      expect(await detail.findByRole("alert")).toHaveTextContent(/showing the last loaded details/i);
      expect(detail.getByText("$125.25", { exact: true })).toBeVisible();
    }
    await user.click(detail.getByRole("button", { name: /^Edit goal$/ }));
    const edit = within(await screen.findByRole("dialog", { name: /^Edit goal$/ }));
    const target = await edit.findByRole("spinbutton", { name: /^Target amount$/ });
    await user.clear(target);
    await user.type(target, "725.5");
    const listReadsBeforeSave = count("/api/goals");
    const summaryReadsBeforeSave = count("/api/goals/summary");
    act(() => { void view.getClient().refetchQueries({ queryKey: goalKeys.detail(ids.goal), exact: true }); });
    await waitFor(() => expect(count(detailPath)).toBe(supersededRead));
    await user.click(edit.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(count(detailPath, "PUT")).toBe(1);
      expect(count(detailPath)).toBe(postSaveRead);
      expect(count("/api/goals")).toBeGreaterThan(listReadsBeforeSave);
      expect(count("/api/goals/summary")).toBeGreaterThan(summaryReadsBeforeSave);
      expect(screen.queryByRole("dialog", { name: /^Edit goal$/ })).not.toBeInTheDocument();
    });

    expect(supersededRequest.signal?.aborted).toBe(true);
    expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();
    await act(async () => { refresh.resolve(failure(status, code)); });
    if (status === 403) await waitFor(() => expect(count(sessionPath)).toBe(2));
    expect(await detail.findByRole("alert")).toHaveTextContent("Unable to load goal details");
    expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();
    expect(detail.queryByText("$500.00", { exact: true })).not.toBeInTheDocument();
    expect(detail.queryByRole("button", { name: /^Edit goal$/ })).not.toBeInTheDocument();
    await act(async () => { superseded.resolve(ok(original)); });
    expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();

    if (status === 403) {
      await act(async () => { sessionRecheck.resolve(ok(session)); });
    }
    nextDetail = recovery.promise;
    await user.click(detail.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(count(detailPath)).toBe(postSaveRead + 1));
    expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();
    await act(async () => { recovery.resolve(ok(updated)); });
    expect(await detail.findByText("$150.25", { exact: true })).toBeVisible();
    expect(detail.getByText("$725.50", { exact: true })).toBeVisible();
    expect(detail.queryByRole("alert")).not.toBeInTheDocument();
    expect(count(detailPath, "PUT")).toBe(1);
  } finally {
    view.unmount();
    superseded.resolve(ok(original));
    refresh.resolve(failure(status, code));
    sessionRecheck.resolve(ok(session));
    recovery.resolve(ok(updated));
  }
});

it.each([
  { status: 503, code: "INTERNAL_ERROR", denied: false, emptyBody: false },
  { status: 0, code: "NETWORK_ERROR", denied: false, emptyBody: false },
  { status: 403, code: "FORBIDDEN", denied: true, emptyBody: false },
  { status: 404, code: "NOT_FOUND", denied: true, emptyBody: false },
  { status: 403, code: "FORBIDDEN", denied: true, emptyBody: true },
  { status: 404, code: "NOT_FOUND", denied: true, emptyBody: true },
])("keeps the draft on a temporary failure and discards it on access loss ($code, empty body $emptyBody)", async ({ status, code, denied, emptyBody }) => {
  // A denied read closes the edit dialog, and the test opens it once more.
  expectMissingDescriptions(denied ? 3 : 2);
  const user = userEvent.setup();
  const refresh = deferredResponse();
  const sessionRecheck = deferredResponse();
  const recovery = deferredResponse();
  const writes: string[] = [];
  let detailReads = 0;
  let sessionReads = 0;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname: path } = new URL(String(input), "http://localhost");
    if (init?.method && init.method !== "GET") {
      writes.push(path);
      throw new Error("Unexpected write while checking a goal edit: " + path);
    }
    if (path === sessionPath) return ++sessionReads === 1 ? ok(session) : sessionRecheck.promise;
    if (path === detailPath) {
      detailReads += 1;
      if (detailReads === 1) return ok(original);
      if (detailReads === 2) return refresh.promise;
      if (denied && detailReads === 3) return failure(503, "INTERNAL_ERROR");
      return recovery.promise;
    }
    if (path === "/api/goals") return ok([]);
    const support = sharedRead(path);
    if (support) return support;
    throw new Error("Unexpected goal workflow read: " + path);
  }));

  const view = mount();
  try {
    const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
    const editName = { name: /^Edit goal$/ };
    await user.click(await detail.findByRole("button", editName));
    const edit = await screen.findByRole("dialog", editName);
    const draft = within(edit);
    const target = await draft.findByRole("spinbutton", { name: /^Target amount$/ });
    await user.clear(target);
    await user.type(target, "999.25");
    expect(target).toHaveValue(999.25);

    act(() => { void view.getClient().refetchQueries({ queryKey: goalKeys.detail(ids.goal), exact: true }); });
    await waitFor(() => expect(detailReads).toBe(2));
    await act(async () => {
      if (status === 0) refresh.reject(new TypeError("Synthetic network failure"));
      else refresh.resolve(emptyBody ? new Response(null, { status }) : failure(status, code));
    });

    if (denied) {
      if (status === 403) await waitFor(() => expect(sessionReads).toBe(2));
      expect(await detail.findByRole("alert")).toHaveTextContent("Unable to load goal details");
      expect(detail.getByText(/unsaved changes were discarded/i)).toBeVisible();
      expect(screen.queryByRole("dialog", editName)).not.toBeInTheDocument();
      expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();

      await user.click(detail.getByRole("button", { name: "Try again" }));
      await waitFor(() => {
        expect(detailReads).toBe(3);
        expect(view.getClient().getQueryState(goalKeys.detail(ids.goal))?.error).toMatchObject({ status: 503 });
        expect(detail.getByRole("button", { name: "Try again" })).toBeEnabled();
      });
      expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();
      expect(screen.queryByRole("dialog", editName)).not.toBeInTheDocument();
    } else {
      expect(await draft.findByRole("alert")).toHaveTextContent(/showing the last loaded details/i);
      expect(screen.getByRole("dialog", editName)).toBe(edit);
      expect(target).toHaveValue(999.25);
      expect(detail.getByText("$125.25", { exact: true })).toBeInTheDocument();
      expect(detail.queryByText(/unsaved changes were discarded/i)).not.toBeInTheDocument();
    }

    await user.click((denied ? detail : draft).getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(detailReads).toBe(denied ? 4 : 3));
    if (denied) expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();
    else expect(target).toHaveValue(999.25);
    await act(async () => { recovery.resolve(ok(updated)); });

    if (denied) {
      if (status === 403) await act(async () => { sessionRecheck.resolve(ok(session)); });
      expect(await detail.findByText("$725.50", { exact: true })).toBeVisible();
      expect(screen.queryByRole("dialog", editName)).not.toBeInTheDocument();
      expect(detail.getByRole("status")).toHaveTextContent(/unsaved changes were discarded/i);
      await user.click(detail.getByRole("button", editName));
      const reopened = within(await screen.findByRole("dialog", editName));
      expect(await reopened.findByRole("spinbutton", { name: /^Target amount$/ })).toHaveValue(725.5);
    } else {
      await waitFor(() => expect(draft.queryByRole("alert")).not.toBeInTheDocument());
      expect(target).toHaveValue(999.25);
      expect(screen.getByRole("dialog", editName)).toBe(edit);
      await user.click(draft.getByRole("button", { name: "Cancel" }));
      expect(await detail.findByText("$725.50", { exact: true })).toBeVisible();
    }
    expect(writes).toEqual([]);
  } finally {
    view.unmount();
    sessionRecheck.resolve(ok(session));
    recovery.resolve(ok(updated));
    refresh.resolve(failure(503, "INTERNAL_ERROR"));
  }
});

it("discards a contribution draft before navigating to another goal with a warm detail", async () => {
  // Three goal views and two contribution drafts.
  expectMissingDescriptions(5);
  const user = userEvent.setup();
  const first: GoalWire<GoalWithProgress> = {
    ...original, name: "Emergency fund", type: "save_up", goalType: "emergency_fund", linkedAccountId: null, progressSource: null,
  };
  const second: GoalWire<GoalWithProgress> = {
    ...first, id: "55555555-5555-4555-8555-555555555555", name: "Home deposit", currency: "ZMW",
    currentAmount: { amount: "200.00", currency: "ZMW" }, targetAmount: { amount: "750.00", currency: "ZMW" },
  };
  const secondPath = "/api/goals/" + second.id;
  const writes: string[] = [];
  let secondReads = 0;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const { pathname: path } = url;
    if (init?.method && init.method !== "GET") {
      writes.push(path);
      throw new Error("Unexpected write while switching goals: " + path);
    }
    if (path === sessionPath) return ok(session);
    if (path === detailPath) return ok(first);
    if (path === secondPath) { secondReads += 1; return ok(second); }
    if (path === "/api/goals") return ok(url.searchParams.get("type") === "pay_down" ? [] : [first, second]);
    const support = sharedRead(path);
    if (support) return support;
    throw new Error("Unexpected goal workflow read: " + path);
  }));

  const view = mount(second.id);
  const detailName = { name: /^Goal details$/ };
  const goalDialog = () => within(screen.getByRole("dialog", detailName));
  const initialDetail = within(await screen.findByRole("dialog", detailName));
  expect(await initialDetail.findByRole("heading", { name: second.name })).toBeVisible();
  expect(secondReads).toBe(1);
  act(() => view.navigate("/goals/" + first.id));
  await waitFor(() => expect(goalDialog().getByRole("heading", { name: first.name })).toBeVisible());
  await waitFor(() => expect(goalDialog().getByRole("button", { name: /^Add Contribution$/ })).toBeEnabled());
  await user.click(goalDialog().getByRole("button", { name: /^Add Contribution$/ }));
  const draft = within(await screen.findByRole("dialog", { name: "Add Contribution to Emergency fund" }));
  const amount = draft.getByRole("spinbutton", { name: /^Amount$/ });
  await user.type(amount, "45.25");
  fireEvent.change(draft.getByLabelText("Date"), { target: { value: "2026-10-15" } });
  await user.type(draft.getByRole("textbox", { name: /^Notes$/ }), "Emergency draft");
  expect(amount).toHaveValue(45.25);
  expect(draft.getByLabelText("Date")).toHaveValue("2026-10-15");
  expect(draft.getByRole("textbox", { name: /^Notes$/ })).toHaveValue("Emergency draft");

  act(() => view.navigate("/goals/" + second.id));
  await waitFor(() => {
    expect(screen.queryByRole("dialog", { name: /^Add Contribution to/ })).not.toBeInTheDocument();
    expect(goalDialog().getByRole("heading", { name: second.name })).toBeVisible();
  });
  expect(secondReads).toBe(1);
  expect(goalDialog().getByRole("status")).toHaveTextContent(/unsaved changes were discarded/i);

  await waitFor(() => expect(goalDialog().getByRole("button", { name: /^Add Contribution$/ })).toBeEnabled());
  await user.click(goalDialog().getByRole("button", { name: /^Add Contribution$/ }));
  const newDraft = within(await screen.findByRole("dialog", { name: "Add Contribution to Home deposit" }));
  expect(newDraft.getByRole("spinbutton", { name: /^Amount$/ })).toHaveDisplayValue("");
  expect(newDraft.getByLabelText("Date")).toHaveValue("");
  expect(newDraft.getByRole("textbox", { name: /^Notes$/ })).toHaveValue("");
  expect(newDraft.getByRole("button", { name: /^Add Contribution$/ })).toBeDisabled();
  expect(writes).toEqual([]);
});
