import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import Layout from "@/components/Layout";
import { SessionBoundary } from "@/components/session/SessionBoundary";
import { CommandPaletteProvider } from "@/contexts/CommandPaletteContext";
import { SessionProvider } from "@/contexts/SessionContext";
import { normalizeGoal, type GoalWire } from "@/features/goals/goalMoney";
import { goalKeys, useGoal, useUpdateGoal, type GoalWithProgress, type UpdateGoalInput } from "@/hooks/useGoals";
import { clearCsrfToken } from "@/lib/api";
import { retireOperationLifetime } from "@/lib/operation-lifetime";
import { NOTIFICATION_TYPES } from "@shared/notificationTypes";

vi.mock("@/components/layout/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("@/components/layout/TopBar", () => ({ TopBar: () => null }));

const ids = {
  subject: "11111111-1111-4111-8111-111111111111",
  household: "22222222-2222-4222-8222-222222222222",
  goal: "33333333-3333-4333-8333-333333333333",
  notice: "44444444-4444-4444-8444-444444444444",
};
const session = {
  state: "ready",
  subject: { id: ids.subject, email: "synthetic@example.invalid", displayName: "Synthetic" },
  household: { id: ids.household, role: "member" },
};
const money = (amount: string) => ({ amount, currency: "USD" });
const date = "2026-10-01";
const complete: GoalWire<GoalWithProgress> = {
  id: ids.goal, householdId: ids.household, name: "Emergency fund", type: "save_up", goalType: "emergency_fund",
  currency: "USD", currentAmount: money("321.25"), targetAmount: money("321.25"), percentComplete: 100, remaining: 0,
  progressAvailability: "available", isArchived: false, isCompleted: true, status: "completed",
  startDate: date, createdAt: date, updatedAt: date,
};
const unavailable: GoalWire<GoalWithProgress> = {
  ...complete, currentAmount: null, targetAmount: money("500.00"), percentComplete: null, remaining: null,
  progressAvailability: "unavailable", isCompleted: null, status: null,
};
const savedNotice = {
  id: ids.notice, userId: ids.subject, householdId: ids.household,
  type: NOTIFICATION_TYPES.GOAL_ACHIEVED,
  title: "Historical notice title", body: "Historical notice body", actionUrl: "/goals/" + ids.goal,
  metadata: { goalId: ids.goal, percentComplete: 100 }, isRead: false, isArchived: false, createdAt: date,
};
const detailPath = "/api/goals/" + ids.goal;
const acknowledgePath = "/api/notifications/" + ids.notice + "/read";
const ok = (data: unknown) => Response.json({ success: true, data });
const failed = (status: number) => Response.json({
  success: false, error: { code: status === 403 ? "FORBIDDEN" : "INTERNAL_ERROR", message: "Synthetic private error" },
}, { status });

function deferred() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

type FixtureNotice = Omit<typeof savedNotice, "type" | "metadata"> & {
  type: typeof NOTIFICATION_TYPES.GOAL_ACHIEVED | typeof NOTIFICATION_TYPES.GOAL_PROGRESS;
  metadata: typeof savedNotice.metadata & { milestone?: number };
};

function mount({ goal = complete, holdFirstGoal = false, primeDetail = false, primeUnavailable = false, invalidateDetail = false, observeDetail = false, notice = savedNotice, editedGoal }: {
  goal?: GoalWire<GoalWithProgress>;
  holdFirstGoal?: boolean;
  primeDetail?: boolean;
  primeUnavailable?: boolean;
  invalidateDetail?: boolean;
  observeDetail?: boolean;
  notice?: FixtureNotice;
  editedGoal?: GoalWire<GoalWithProgress>;
} = {}) {
  const location = memoryLocation({ path: "/goals" });
  const sessionCheck = deferred();
  const queued: ReturnType<typeof deferred>[] = [];
  const queuedNotices: ReturnType<typeof deferred>[] = [];
  const pending: ReturnType<typeof deferred>[] = [];
  const writes: Array<{ path: string; method: string; headers: Headers; body?: string }> = [];
  const reads = { goal: 0, session: 0, notices: 0 };
  let readNotice = false;
  let client: QueryClient | undefined;
  let saveGoalEdit: ((data: UpdateGoalInput) => Promise<unknown>) | undefined;

  function holdGoal() {
    const response = deferred();
    queued.push(response);
    pending.push(response);
    return response;
  }
  const firstGoal = holdFirstGoal ? holdGoal() : undefined;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname: path, searchParams } = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({
        path, method, headers: new Headers(init?.headers),
        body: typeof init?.body === "string" ? init.body : undefined,
      });
      if (editedGoal && path === detailPath && method === "PUT") return ok(editedGoal);
      if (path !== acknowledgePath || method !== "PUT") throw new Error("Unexpected milestone write");
      readNotice = true;
      return ok({ ...notice, isRead: true });
    }
    if (path === "/api/auth/session") return ++reads.session === 1 ? ok(session) : sessionCheck.promise;
    if (path === detailPath) {
      reads.goal += 1;
      return queued.shift()?.promise ?? ok(goal);
    }
    if (path === "/api/notifications" && searchParams.get("unreadOnly") === "true" && searchParams.get("limit") === "20") {
      reads.notices += 1;
      return queuedNotices.shift()?.promise ?? ok(readNotice ? [] : [notice]);
    }
    if (path === "/api/csrf-token") return Response.json({ csrfToken: "synthetic-milestone-read" });
    if (path === "/api/settings/profile") return ok({ profile: { id: ids.subject, fullName: "Synthetic" } });
    if (path === "/api/settings/display") return ok({ settings: {
      userId: ids.subject, currency: "USD", theme: "light", timezone: "Africa/Lusaka",
      numberFormat: "US", dateFormat: "MM/DD/YYYY", firstDayOfWeek: "Sunday", viewMode: "comfortable",
    } });
    if (path === "/api/household/general") return ok({ household: {
      id: ids.household, name: "Synthetic household", currency: "USD", timeZone: "Africa/Lusaka",
    } });
    if (path === "/api/accounts") return ok([]);
    throw new Error("Unexpected milestone read " + path);
  }));

  function OrdinaryGoalObserver() {
    useGoal(ids.goal);
    return null;
  }

  function GoalEditObserver() {
    const { mutateAsync } = useUpdateGoal();
    saveGoalEdit = (data) => mutateAsync({ id: ids.goal, data });
    return null;
  }

  function Shell() {
    const queryClient = useQueryClient();
    client = queryClient;
    const [ready, setReady] = useState(!primeDetail);
    useEffect(() => {
      if (!primeDetail) return;
      queryClient.setQueryData(goalKeys.detail(ids.goal), normalizeGoal(primeUnavailable ? unavailable : complete));
      if (invalidateDetail) {
        void queryClient.invalidateQueries({ queryKey: goalKeys.detail(ids.goal), exact: true, refetchType: "none" });
      }
      setReady(true);
    }, [invalidateDetail, primeDetail, primeUnavailable, queryClient]);
    if (!ready) return null;
    return (
      <Layout>
        {observeDetail && <OrdinaryGoalObserver />}
        {editedGoal && <GoalEditObserver />}
        <h1>Goals page</h1>
      </Layout>
    );
  }

  const view = render(
    <Router hook={location.hook} searchHook={location.searchHook}>
      <SessionProvider>
        <SessionBoundary>
          <CommandPaletteProvider><Shell /></CommandPaletteProvider>
        </SessionBoundary>
      </SessionProvider>
    </Router>,
  );

  return {
    firstGoal, reads, writes, holdGoal,
    saveGoalEdit(data: UpdateGoalInput) {
      if (!saveGoalEdit) throw new Error("Goal edit hook is not mounted");
      return saveGoalEdit(data);
    },
    goalReadsPending() {
      if (!client) throw new Error("Session query client is not mounted");
      return client.isFetching({ queryKey: goalKeys.detail(ids.goal) });
    },
    holdNotices() {
      const response = deferred();
      queuedNotices.push(response);
      pending.push(response);
      return response;
    },
    refreshNotices() {
      if (!client) throw new Error("Session query client is not mounted");
      void client.refetchQueries({ queryKey: ["notifications", { limit: 20, unreadOnly: true }], exact: true });
    },
    invalidateGoal() {
      if (!client) throw new Error("Session query client is not mounted");
      void client.invalidateQueries({ queryKey: goalKeys.detail(ids.goal) });
    },
    refreshOrdinaryGoal() {
      if (!client) throw new Error("Session query client is not mounted");
      void client.refetchQueries({ queryKey: goalKeys.detail(ids.goal), exact: true });
    },
    dispose() {
      view.unmount();
      sessionCheck.resolve(ok(session));
      pending.forEach(response => response.resolve(failed(503)));
    },
  };
}

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  clearCsrfToken();
  vi.unstubAllGlobals();
});

const completedDialog = { name: "Goal Completed!" };

function expectNoMilestone() {
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(screen.queryByText(/\$321\.25|100%|Congratulations!|Historical notice/)).not.toBeInTheDocument();
}

it.each([403, 404])("withdraws a celebration on %s and keeps the notice unread through subsequent failures", async status => {
  const user = userEvent.setup();
  const view = mount();
  try {
    const initial = await screen.findByRole("dialog", completedDialog);
    expect(await within(initial).findByText("$321.25", { exact: true })).toBeVisible();
    expect(within(initial).getByText("100%", { exact: true })).toBeVisible();

    const refusal = view.holdGoal();
    act(() => view.invalidateGoal());
    await waitFor(() => expect(view.reads.goal).toBe(2));
    expect(screen.getByRole("dialog", completedDialog)).toBe(initial);
    await act(async () => { refusal.resolve(failed(status)); });
    if (status === 403) await waitFor(() => expect(view.reads.session).toBe(2));
    await waitFor(expectNoMilestone);

    const temporary = view.holdGoal();
    act(() => view.invalidateGoal());
    await waitFor(() => expect(view.reads.goal).toBe(3));
    await act(async () => { temporary.resolve(failed(503)); });
    expectNoMilestone();

    const redacted = view.holdGoal();
    act(() => view.invalidateGoal());
    await waitFor(() => expect(view.reads.goal).toBe(4));
    await act(async () => { redacted.resolve(ok(unavailable)); });
    expectNoMilestone();
    expect(view.writes).toEqual([]);

    const authorized = view.holdGoal();
    act(() => view.invalidateGoal());
    await waitFor(() => expect(view.reads.goal).toBe(5));
    expectNoMilestone();
    await act(async () => { authorized.resolve(ok({
      ...complete, currentAmount: money("415.75"), targetAmount: money("415.75"),
    })); });
    const recovered = within(await screen.findByRole("dialog", completedDialog));
    expect(recovered.getByText("$415.75", { exact: true })).toBeVisible();
    expect(recovered.getByText("100%", { exact: true })).toBeVisible();
    expect(view.writes).toEqual([]);
    await user.click(recovered.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(view.writes).toHaveLength(1));
    const [write] = view.writes;
    expect(write).toMatchObject({ path: acknowledgePath, method: "PUT" });
    expect(write.headers.get("x-capital-subject")).toBe(ids.subject);
    expect(write.headers.get("x-capital-household")).toBe(ids.household);
    expect(write.headers.get("x-csrf-token")).toBe("synthetic-milestone-read");
  } finally {
    view.dispose();
  }
});

it.each([
  { invalidateDetail: false, primeUnavailable: false },
  { invalidateDetail: true, primeUnavailable: false },
  { invalidateDetail: true, primeUnavailable: true },
])("verifies a new notice separately from closed detail (invalidated: $invalidateDetail, redacted: $primeUnavailable)", async ({ invalidateDetail, primeUnavailable }) => {
  const view = mount({ holdFirstGoal: true, primeDetail: true, invalidateDetail, primeUnavailable });
  try {
    await waitFor(() => expect(view.reads.goal).toBe(1));
    expectNoMilestone();
    await act(async () => { view.firstGoal?.resolve(ok(invalidateDetail ? complete : unavailable)); });
    if (invalidateDetail) {
      expect(await screen.findByRole("dialog", completedDialog)).toBeVisible();
    } else {
      expectNoMilestone();
    }
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it.each([
  { label: "missing balance", goal: { ...unavailable, progressAvailability: "available" as const } },
  { label: "missing visibility verdict", goal: { ...complete, progressAvailability: undefined } },
  { label: "unavailable debt", goal: { ...unavailable, type: "pay_down" as const } },
])("shows nothing and leaves notices unread with $label", async ({ goal }) => {
  const notice = { ...savedNotice, type: NOTIFICATION_TYPES.GOAL_PROGRESS, metadata: {
    ...savedNotice.metadata, milestone: 50,
  } };
  const view = mount({ holdFirstGoal: true, notice });
  try {
    await waitFor(() => expect(view.reads.goal).toBe(1));
    await act(async () => { view.firstGoal?.resolve(ok(goal)); });
    expectNoMilestone();
    expect(screen.queryByText(/Halfway There|50%|\$0\.00/)).not.toBeInTheDocument();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("keeps the same open celebration through list refresh, list failure and goal failure", async () => {
  const view = mount();
  try {
    const visible = await screen.findByRole("dialog", completedDialog);
    expect(await within(visible).findByText("$321.25", { exact: true })).toBeVisible();

    const refresh = view.holdNotices();
    act(() => view.refreshNotices());
    await waitFor(() => expect(view.reads.notices).toBe(2));
    expect(screen.getByRole("dialog", completedDialog)).toBe(visible);
    await act(async () => { refresh.resolve(ok([savedNotice])); });
    expect(screen.getByRole("dialog", completedDialog)).toBe(visible);
    expect(view.reads.goal).toBe(1);

    const transientList = view.holdNotices();
    act(() => view.refreshNotices());
    await waitFor(() => expect(view.reads.notices).toBe(3));
    await act(async () => { transientList.resolve(failed(503)); });
    expect(screen.getByRole("dialog", completedDialog)).toBe(visible);

    const transientGoal = view.holdGoal();
    act(() => view.invalidateGoal());
    await waitFor(() => expect(view.reads.goal).toBe(2));
    await act(async () => { transientGoal.resolve(failed(503)); });
    expect(screen.getByRole("dialog", completedDialog)).toBe(visible);
    expect(within(visible).getByText("$321.25", { exact: true })).toBeVisible();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("preserves genuine zero progress after a confirmed current read", async () => {
  const notice = { ...savedNotice, type: NOTIFICATION_TYPES.GOAL_PROGRESS, metadata: {
    ...savedNotice.metadata, milestone: 25,
  } };
  const view = mount({ goal: {
    ...complete, currentAmount: money("0.00"), targetAmount: money("500.00"), isCompleted: false,
  }, notice });
  try {
    const visible = within(await screen.findByRole("dialog", { name: "Great Start!" }));
    expect(visible.getByText("$0.00", { exact: true })).toBeVisible();
    expect(visible.getByText("0%", { exact: true })).toBeVisible();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("rechecks goal visibility after a refused notification read recovers", async () => {
  const view = mount();
  try {
    const visible = await screen.findByRole("dialog", completedDialog);
    const refusal = view.holdNotices();
    act(() => view.refreshNotices());
    await waitFor(() => expect(view.reads.notices).toBe(2));
    expect(screen.getByRole("dialog", completedDialog)).toBe(visible);
    await act(async () => { refusal.resolve(failed(403)); });
    await waitFor(() => expect(view.reads.session).toBe(2));
    await waitFor(expectNoMilestone);

    const temporary = view.holdNotices();
    act(() => view.refreshNotices());
    await waitFor(() => expect(view.reads.notices).toBe(3));
    await act(async () => { temporary.resolve(failed(503)); });
    expectNoMilestone();
    expect(view.reads.goal).toBe(1);

    const notices = view.holdNotices();
    const goal = view.holdGoal();
    act(() => view.refreshNotices());
    await waitFor(() => expect(view.reads.notices).toBe(4));
    await act(async () => { notices.resolve(ok([savedNotice])); });
    await waitFor(() => expect(view.reads.goal).toBe(2));
    expectNoMilestone();
    await act(async () => { goal.resolve(ok(unavailable)); });
    expectNoMilestone();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("withdraws an open milestone on ordinary detail refusal even when notifications refresh successfully", async () => {
  const view = mount({ primeDetail: true, observeDetail: true });
  try {
    const visible = await screen.findByRole("dialog", completedDialog);
    expect(await within(visible).findByText("$321.25", { exact: true })).toBeVisible();

    const refusal = view.holdGoal();
    act(() => view.refreshOrdinaryGoal());
    await waitFor(() => expect(view.reads.goal).toBe(2));
    expect(screen.getByRole("dialog", completedDialog)).toBe(visible);
    await act(async () => { refusal.resolve(failed(403)); });
    await waitFor(() => expect(view.reads.session).toBe(2));
    await waitFor(expectNoMilestone);

    const poll = view.holdNotices();
    act(() => view.refreshNotices());
    await waitFor(() => expect(view.reads.notices).toBe(2));
    await act(async () => { poll.resolve(ok([savedNotice])); });
    expectNoMilestone();
    expect(view.reads.goal).toBe(2);

    const temporary = view.holdGoal();
    act(() => view.refreshOrdinaryGoal());
    await waitFor(() => expect(view.reads.goal).toBe(3));
    await act(async () => { temporary.resolve(failed(503)); });
    expectNoMilestone();

    const ordinary = view.holdGoal();
    const milestone = view.holdGoal();
    act(() => view.refreshOrdinaryGoal());
    await waitFor(() => expect(view.reads.goal).toBe(4));
    await act(async () => { ordinary.resolve(ok(complete)); });
    await waitFor(() => expect(view.reads.goal).toBe(5));
    expectNoMilestone();

    await act(async () => { milestone.resolve(ok({
      ...complete, currentAmount: money("415.75"), targetAmount: money("415.75"),
    })); });
    const recovered = within(await screen.findByRole("dialog", completedDialog));
    expect(recovered.getByText("$415.75", { exact: true })).toBeVisible();
    expect(recovered.queryByText(/\$321\.25/)).not.toBeInTheDocument();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("clears a warm milestone when notification refresh returns an invalid list", async () => {
  const view = mount();
  try {
    expect(await screen.findByRole("dialog", completedDialog)).toBeVisible();
    const notices = view.holdNotices();
    act(() => view.refreshNotices());
    await waitFor(() => expect(view.reads.notices).toBe(2));
    await act(async () => { notices.resolve(ok({ items: [savedNotice] })); });

    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText(/321\.25|100%|Emergency fund/)).not.toBeInTheDocument();
    expect(view.reads.goal).toBe(1);
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("shows no popup after ordinary detail redaction or a later temporary error", async () => {
  const view = mount({ primeDetail: true, observeDetail: true });
  try {
    const visible = await screen.findByRole("dialog", completedDialog);
    const ordinary = view.holdGoal();
    act(() => view.refreshOrdinaryGoal());
    await waitFor(() => expect(view.reads.goal).toBe(2));
    expect(screen.getByRole("dialog", completedDialog)).toBe(visible);
    await act(async () => { ordinary.resolve(ok(unavailable)); });
    await waitFor(expectNoMilestone);

    const temporary = view.holdGoal();
    act(() => view.refreshOrdinaryGoal());
    await waitFor(() => expect(view.reads.goal).toBe(3));
    await act(async () => { temporary.resolve(failed(503)); });
    expectNoMilestone();
    expect(view.reads.goal).toBe(3);
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("leaves an authorized milestone unread when the viewer dismisses it without Continue", async () => {
  const user = userEvent.setup();
  const view = mount();
  try {
    expect(await screen.findByRole("dialog", completedDialog)).toBeVisible();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("formats both milestone amounts in the goal's native currency", async () => {
  const notice = { ...savedNotice, type: NOTIFICATION_TYPES.GOAL_PROGRESS, metadata: {
    ...savedNotice.metadata, milestone: 25,
  } };
  const view = mount({ goal: {
    ...complete, currency: "EUR", currentAmount: { amount: "125.50", currency: "EUR" },
    targetAmount: { amount: "500.00", currency: "EUR" }, isCompleted: false,
  }, notice });
  try {
    const visible = within(await screen.findByRole("dialog", { name: "Great Start!" }));
    expect(visible.getByText("€125.50", { exact: true })).toBeVisible();
    expect(visible.getByText("of €500.00", { exact: true })).toBeVisible();
    expect(visible.queryByText(/\$125\.50|\$500\.00/)).not.toBeInTheDocument();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("withholds the verified milestone after a real goal edit until its scoped readback succeeds", async () => {
  const user = userEvent.setup();
  const edit = { targetAmount: money("415.75") };
  const editedGoal: GoalWire<GoalWithProgress> = {
    ...complete, ...edit, isCompleted: false, status: "on_track", percentComplete: 77, remaining: 94.5,
  };
  const view = mount({ editedGoal });
  try {
    const initial = within(await screen.findByRole("dialog", completedDialog));
    expect(await initial.findByText("of $321.25", { exact: true })).toBeVisible();
    expect(view.reads.goal).toBe(1);
    expect(view.writes).toEqual([]);

    const postWrite = view.holdGoal();
    await act(async () => {
      expect(await view.saveGoalEdit(edit)).toMatchObject({ id: ids.goal, targetAmount: "415.75" });
    });
    await waitFor(() => {
      expect(view.reads.goal).toBe(2);
      expect(view.goalReadsPending()).toBe(1);
      expectNoMilestone();
    });
    const [write] = view.writes;
    expect(view.writes).toHaveLength(1);
    expect(write).toMatchObject({ method: "PUT", path: detailPath });
    expect(JSON.parse(write.body ?? "{}")).toEqual(edit);
    expect(write.headers.get("x-capital-subject")).toBe(ids.subject);
    expect(write.headers.get("x-capital-household")).toBe(ids.household);

    await act(async () => { postWrite.resolve(failed(503)); });
    await waitFor(() => expect(view.goalReadsPending()).toBe(0));
    expectNoMilestone();
    expect(view.writes).toHaveLength(1);

    const recovery = view.holdGoal();
    act(() => view.invalidateGoal());
    await waitFor(() => {
      expect(view.reads.goal).toBe(3);
      expect(view.goalReadsPending()).toBe(1);
      expectNoMilestone();
    });
    await act(async () => { recovery.resolve(ok(editedGoal)); });

    const restored = within(await screen.findByRole("dialog", completedDialog));
    expect(restored.getByText("of $415.75", { exact: true })).toBeVisible();
    expect(restored.getByText("77%", { exact: true })).toBeVisible();
    expect(restored.queryByText("of $321.25", { exact: true })).not.toBeInTheDocument();
    expect(view.writes).toHaveLength(1);

    await user.click(restored.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(view.writes.map(({ path }) => path)).toEqual([detailPath, acknowledgePath]));
  } finally {
    view.dispose();
  }
});
