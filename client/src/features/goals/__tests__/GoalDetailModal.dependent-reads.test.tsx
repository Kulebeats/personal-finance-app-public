import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, expect, it, vi } from "vitest";
import { SessionBoundary } from "@/components/session/SessionBoundary";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionProvider } from "@/contexts/SessionContext";
import type { GoalWire } from "@/features/goals/goalMoney";
import { goalKeys, type GoalWithProgress, type GoalsSummaryResponse } from "@/hooks/useGoals";
import { transactionKeys } from "@/hooks/useTransactions";
import { retireOperationLifetime } from "@/lib/operation-lifetime";
import { clearCsrfToken } from "@/lib/api";
import Goals from "@/pages/Goals";

vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/features/goals/components/GoalAccountsModal", () => ({ GoalAccountsModal: () => null }));
vi.mock("@/features/goals/components/GoalCreationWizard", () => ({ GoalCreationWizard: () => null }));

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
const money = (amount: string) => ({ amount, currency: "ZMW" });
const date = "2026-10-01";
const linkCsrfToken = "signed-link-continuity-token";
const goalFixture: GoalWire<GoalWithProgress> = {
  id: ids.goal, householdId: ids.household, name: "Emergency fund", type: "save_up", goalType: "emergency_fund",
  currency: "ZMW", currentAmount: money("80"), targetAmount: money("500"), percentComplete: 16, remaining: 420,
  progressAvailability: "available", isArchived: false, isCompleted: false, status: "on_track",
  startDate: date, createdAt: date, updatedAt: date,
};
const summary: GoalsSummaryResponse = {
  saveUp: { total: 0, onTrack: 0, behind: 0, atRisk: 0, completed: 0, totalSaved: money("0"), totalTarget: money("0"), overallProgress: 0 },
  payDown: { total: 0, totalDebt: money("0"), totalPaid: money("0"), projectedInterest: money("0"), onTrack: 0, behind: 0 },
  recentActivity: [], upcomingMilestones: [],
};

const ok = (data: unknown) => Response.json({ success: true, data });
const failed = (status: number) => Response.json({
  success: false,
  error: {
    code: ({ 401: "UNAUTHENTICATED", 403: "FORBIDDEN", 404: "NOT_FOUND" } as Record<number, string>)[status] ?? "INTERNAL_ERROR",
    message: "Synthetic private error detail",
  },
}, { status });
const transactionPage = (data: object[]) => Response.json({
  success: true, data, pagination: {
    limit: 50, offset: 0, count: data.length, totalCount: data.length,
    total: data.length, page: 1, pageSize: data.length, hasNext: false, hasPrev: false,
  },
});
function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

const dependent = {
  Assignments: { key: goalKeys.assignments(ids.goal), old: /Formerly shared savings/, recovered: /Verified savings/ },
  Activity: { key: goalKeys.activity(ids.goal, { limit: 20 }), old: /Former source activity/, recovered: /Verified activity/ },
  Transfers: { key: goalKeys.transfersForGoal(ids.goal), old: /123\.45/, recovered: /Amount hidden/ },
  Payments: {
    key: transactionKeys.list({ accountId: ids.account, limit: 50, type: "transfer" }),
    old: /Formerly visible payment/, recovered: /Verified payment/,
  },
  "Contribution history": {
    key: goalKeys.contributions(ids.goal), old: /Former contribution note/, recovered: /No contributions recorded/,
  },
  "Linked transactions": {
    key: goalKeys.transactions(ids.goal), old: /Former linked deposit/, recovered: /No linked transactions/,
  },
};
type Section = keyof typeof dependent;
const sections: Section[] = ["Assignments", "Activity", "Transfers", "Payments"];
const historySections = ["Contribution history", "Linked transactions"] as const;
type HistorySection = typeof historySections[number];

const income = (id: string, name: string) => ({ id, date, name, type: "income", amount: money("12"), currency: "ZMW" });
const linkable = income("71717171-7171-4171-8171-717171717171", "Linkable income");
const otherLinkable = income("82828282-8282-4282-8282-828282828282", "Another income");
const formerLinked = income("synthetic-former-link", "Former linked deposit");
const goalLink = (transaction: ReturnType<typeof income>) => ({
  id: "link-" + transaction.id, transactionId: transaction.id, linkType: "contribution",
  amount: money("12"), transaction,
});

function readResponse(section: Section, recovered = false) {
  switch (section) {
    case "Assignments":
      return ok([{
        id: "synthetic-assignment", accountId: ids.account, assignmentType: "partial_balance",
        accountName: recovered ? "Verified savings" : "Formerly shared savings",
        partialAmount: money(recovered ? "30" : "45.25"), autoUpdate: false,
      }]);
    case "Activity":
      return ok([{
        id: "synthetic-activity", activityType: "contribution_added", createdAt: date,
        metadata: { description: recovered ? "Verified activity" : "Former source activity" },
        amount: recovered ? null : money("35"),
      }]);
    case "Transfers":
      return ok([{ id: "synthetic-transfer", fromGoalId: ids.goal, createdAt: date, amount: recovered ? null : money("123.45") }]);
    case "Payments":
      return transactionPage([{
        id: "synthetic-payment", date, name: recovered ? "Verified payment" : "Formerly visible payment",
        amount: money(recovered ? "20" : "52.50"), type: "transfer", isTransferIn: true,
      }]);
    case "Contribution history":
      return ok([{ id: "synthetic-contribution", date, notes: "Former contribution note", amount: money("31.25") }]);
    case "Linked transactions":
      return ok([goalLink(formerLinked)]);
  }
}

function mount(
  workflow: "save_up" | "pay_down" | "investment" = "save_up",
  initialAssignments?: ReturnType<typeof deferredResponse>,
  initialHistory?: { section: HistorySection; response: ReturnType<typeof deferredResponse> },
  linkAcknowledgement?: ReturnType<typeof deferredResponse>,
) {
  const goal: GoalWire<GoalWithProgress> = workflow === "pay_down"
    ? { ...goalFixture, type: "pay_down", goalType: "credit_card", name: "Card payoff", debtAccountId: ids.account }
    : workflow === "investment"
      ? { ...goalFixture, type: "investment", goalType: "retirement", name: "Retirement", progressSource: "contributions" }
      : goalFixture;
  const linkedGoal: GoalWire<GoalWithProgress> = { ...goal, currentAmount: money("92"), percentComplete: 18.4, remaining: 408 };
  const detailPath = "/api/goals/" + ids.goal;
  const linksPath = detailPath + "/transactions";
  const location = memoryLocation({ path: "/goals/" + ids.goal });
  const sessionCheck = deferredResponse();
  const requests: Record<Section, number> = {
    Assignments: 0, Activity: 0, Transfers: 0, Payments: 0, "Contribution history": 0, "Linked transactions": 0,
  };
  const next = new Map<Section, ReturnType<typeof deferredResponse>>();
  const pending: Array<ReturnType<typeof deferredResponse>> = [];
  if (initialAssignments) {
    next.set("Assignments", initialAssignments);
    pending.push(initialAssignments);
  }
  if (initialHistory) {
    next.set(initialHistory.section, initialHistory.response);
    pending.push(initialHistory.response);
  }
  const writes: string[] = [];
  const linkPosts: unknown[] = [];
  let linkConfirmed = false;
  let candidateReads = 0;
  let nextCandidates: ReturnType<typeof deferredResponse> | undefined;

  function expectSignedRequest(init?: RequestInit) {
    const headers = new Headers(init?.headers);
    expect(headers.get("x-capital-subject")).toBe(ids.subject);
    expect(headers.get("x-capital-household")).toBe(ids.household);
    expect(init?.credentials).toBe("include");
    return headers;
  }
  const retrySession = vi.fn(() => sessionCheck.promise);
  let sessionReads = 0;
  let client: QueryClient | undefined;

  function read(section: Section) {
    requests[section] += 1;
    const response = next.get(section);
    next.delete(section);
    if (response) return response.promise;
    return workflow !== "investment" && (section === "Contribution history" || section === "Linked transactions")
      ? ok([])
      : readResponse(section);
  }

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname: path, searchParams } = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push(method + " " + path);
      if (linkAcknowledgement && method === "POST" && path === linksPath && writes.length === 1) {
        expect(expectSignedRequest(init).get("x-csrf-token")).toBe(linkCsrfToken);
        linkPosts.push(JSON.parse(String(init?.body)));
        const response = await linkAcknowledgement.promise;
        linkConfirmed = response.status === 201;
        return response;
      }
      throw new Error("Unexpected write in the goal-dependent read fixture");
    }
    if (path === "/api/auth/session") return ++sessionReads === 1 ? ok(session) : retrySession();
    if (path === "/api/csrf-token" && linkAcknowledgement) return Response.json({ csrfToken: linkCsrfToken });
    if (path === detailPath + "/assignments") return read("Assignments");
    if (path === detailPath + "/activity" && searchParams.get("limit") === "20") return read("Activity");
    if (path === detailPath + "/transfers") return read("Transfers");
    if (path === "/api/transactions" && searchParams.get("limit") === "50") {
      if (searchParams.get("accountId") === ids.account && searchParams.get("type") === "transfer") return read("Payments");
      if (searchParams.size === 1) {
        candidateReads += 1;
        const heldCandidates = nextCandidates;
        nextCandidates = undefined;
        if (heldCandidates) {
          expectSignedRequest(init);
          return heldCandidates.promise;
        }
        if (linkAcknowledgement) return transactionPage([formerLinked, linkable, otherLinkable]);
        return transactionPage(workflow === "investment" ? [linkable, otherLinkable] : [linkable]);
      }
    }
    if (path === detailPath) return ok(linkConfirmed ? linkedGoal : goal);
    if (path === "/api/goals") return ok(searchParams.get("type") === workflow ? [goal] : []);
    if (path === "/api/goals/summary") return ok(summary);
    if (path === detailPath + "/contributions") return read("Contribution history");
    if (path === linksPath) {
      if (linkAcknowledgement) expectSignedRequest(init);
      return read("Linked transactions");
    }
    if (path === "/api/goals/available-funds") return ok([]);
    if (path === "/api/accounts") return ok([{
      id: "55555555-5555-4555-8555-555555555555", householdId: ids.household,
      name: "Available cash", type: "checking", currency: "ZMW", balance: "100.00",
    }]);
    if (path === detailPath + "/payoff-scenarios") return ok(null);
    if (path === "/api/settings/display") return ok({ settings: {
      userId: ids.subject, currency: "ZMW", theme: "light", timezone: "Africa/Lusaka",
      numberFormat: "US", dateFormat: "MM/DD/YYYY", firstDayOfWeek: "Sunday", viewMode: "comfortable",
    } });
    if (path === "/api/household/general") return ok({ household: {
      id: ids.household, name: "Synthetic household", currency: "ZMW", timeZone: "Africa/Lusaka",
    } });
    throw new Error("Unexpected goal-dependent read: " + path);
  }));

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
    goal, linkedGoal, requests, retrySession, writes, linkPosts,
    hold(section: Section) {
      const response = deferredResponse();
      next.set(section, response);
      pending.push(response);
      return response;
    },
    refresh(section: Section) {
      if (!client) throw new Error("The session query client is not ready");
      void client.refetchQueries({ queryKey: dependent[section].key, exact: true });
    },
    candidateReadCount: () => candidateReads,
    holdCandidates() {
      const response = deferredResponse();
      nextCandidates = response;
      pending.push(response);
      return response;
    },
    refreshCandidates() {
      if (!client) throw new Error("The session query client is not ready");
      void client.refetchQueries({ queryKey: transactionKeys.list({ limit: 50 }), exact: true });
    },
    resumeSession() { sessionCheck.resolve(ok(session)); },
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

it.each(sections)("withdraws warm %s on refusal and retries only that read", async section => {
  const user = userEvent.setup();
  const view = mount(section === "Payments" ? "pay_down" : "save_up");
  const { old, recovered } = dependent[section];
  try {
    const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
    expect(await detail.findByRole("heading", { name: view.goal.name })).toBeVisible();
    const select = async (name: string) => {
      await user.click(detail.getByRole("tab", { name }));
      return within(detail.getByRole("tabpanel", { name }));
    };
    const panel = await select(section);
    expect(await panel.findByText(old)).toBeVisible();

    const refresh = view.hold(section);
    act(() => view.refresh(section));
    await waitFor(() => {
      expect(view.requests[section]).toBe(2);
      expect(panel.getByText(old)).toBeVisible();
    });
    await act(async () => { refresh.resolve(failed(403)); });

    await waitFor(() => expect(view.retrySession).toHaveBeenCalledTimes(1));
    expect(await panel.findByRole("alert")).toHaveTextContent(/unable to verify/i);
    expect(panel.queryByText(old)).not.toBeInTheDocument();
    expect(panel.queryByText(/Synthetic private error detail/)).not.toBeInTheDocument();
    if (section === "Assignments") {
      expect(panel.queryByRole("button", { name: "Remove" })).not.toBeInTheDocument();
      expect(panel.queryByRole("button", { name: "Assign" })).not.toBeInTheDocument();
    }
    if (section === "Transfers") expect(panel.getByRole("button", { name: "New transfer" })).toBeEnabled();

    const overview = await select("Overview");
    expect(overview.getByRole("heading", { name: view.goal.name })).toBeVisible();
    if (section === "Assignments") {
      expect(overview.getByRole("button", { name: "Add Contribution" })).toBeDisabled();
      const transactions = await select("Transactions");
      expect(transactions.getByRole("button", { name: "Link transaction" })).toBeDisabled();
    }
    if (section === "Activity") {
      const transfers = await select("Transfers");
      expect(await transfers.findByText(dependent.Transfers.old)).toBeVisible();
      const transferFailure = view.hold("Transfers");
      act(() => view.refresh("Transfers"));
      await waitFor(() => expect(view.requests.Transfers).toBe(2));
      await act(async () => { transferFailure.resolve(failed(503)); });
      expect(await transfers.findByRole("alert")).toHaveTextContent(/unable to verify transfers/i);
    }
    const currentPanel = await select(section);
    const siblingCounts = { ...view.requests };
    const failedRetry = view.hold(section);
    await user.click(currentPanel.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests[section]).toBe(3));
    expect(currentPanel.queryByText(old)).not.toBeInTheDocument();
    await act(async () => { failedRetry.resolve(failed(503)); });
    expect(await currentPanel.findByRole("alert")).toHaveTextContent(/unable to verify/i);
    expect(currentPanel.queryByText(old)).not.toBeInTheDocument();

    const retry = view.hold(section);
    await user.click(currentPanel.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests[section]).toBe(4));
    await act(async () => { retry.resolve(readResponse(section, true)); });
    expect(await currentPanel.findByText(recovered)).toBeVisible();
    expect(currentPanel.queryByText(old)).not.toBeInTheDocument();
    expect(view.requests).toEqual({ ...siblingCounts, [section]: 4 });
    if (section === "Activity") {
      const transfers = await select("Transfers");
      expect(transfers.getByRole("alert")).toHaveTextContent(/unable to verify transfers/i);
      expect(transfers.getByText(dependent.Transfers.old)).toBeVisible();
    }
    if (section === "Assignments") {
      expect((await select("Overview")).getByRole("button", { name: "Add Contribution" })).toBeEnabled();
      expect((await select("Transactions")).getByRole("button", { name: "Link transaction" })).toBeEnabled();
    }
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it.each(["contribution", "link"] as const)("blocks writes from an already open %s draft until assignments recover", async action => {
  const user = userEvent.setup();
  const view = mount();
  try {
    const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
    if (action === "link") await user.click(await detail.findByRole("tab", { name: "Transactions" }));
    const opener = action === "link" ? "Link transaction" : "Add Contribution";
    const button = await detail.findByRole("button", { name: opener });
    await waitFor(() => expect(button).toBeEnabled());
    await user.click(button);
    const dialog = await screen.findByRole("dialog", { name: action === "link" ? /^Link a transaction$/ : /^Add Contribution to Emergency fund$/ });
    const draft = within(dialog);
    if (action === "link") {
      expect(await draft.findByText("Linkable income")).toBeVisible();
      await user.click(draft.getByRole("checkbox"));
      expect(draft.getByRole("button", { name: "Link selected" })).toBeEnabled();
    } else {
      await user.type(draft.getByRole("spinbutton", { name: "Amount" }), "15.25");
      expect(draft.getByRole("button", { name: "Add Contribution" })).toBeEnabled();
    }

    const refusal = view.hold("Assignments");
    act(() => view.refresh("Assignments"));
    await waitFor(() => expect(view.requests.Assignments).toBe(2));
    await act(async () => { refusal.resolve(failed(403)); });
    await waitFor(() => expect(view.retrySession).toHaveBeenCalledTimes(1));
    expect(await draft.findByRole("alert")).toHaveTextContent(/unable to verify assignments/i);
    if (action === "link") {
      expect(draft.queryByRole("button", { name: "Link" })).not.toBeInTheDocument();
      expect(draft.queryByRole("button", { name: "Link selected" })).not.toBeInTheDocument();
    } else {
      expect(draft.getByRole("spinbutton", { name: "Amount" })).toHaveValue(15.25);
      const submit = draft.getByRole("button", { name: "Add Contribution" });
      expect(submit).toBeDisabled();
      await user.click(submit);
    }

    const retry = view.hold("Assignments");
    await user.click(draft.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests.Assignments).toBe(3));
    await act(async () => { retry.resolve(ok([])); });
    if (action === "link") {
      expect(await draft.findByRole("button", { name: "Link selected" })).toBeEnabled();
      expect(draft.getByRole("checkbox")).toBeChecked();
    } else {
      await waitFor(() => expect(draft.getByRole("button", { name: "Add Contribution" })).toBeEnabled());
      expect(draft.getByRole("spinbutton", { name: "Amount" })).toHaveValue(15.25);
    }
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("requires the initial assignment read and keeps the verified auto-sync restriction", async () => {
  const user = userEvent.setup();
  const initialAssignments = deferredResponse();
  const view = mount("save_up", initialAssignments);
  try {
    const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
    expect(await detail.findByRole("button", { name: "Add Contribution" })).toBeDisabled();
    await user.click(detail.getByRole("tab", { name: "Transactions" }));
    const link = detail.getByRole("button", { name: "Link transaction" });
    expect(link).toBeDisabled();

    await act(async () => { initialAssignments.resolve(ok([{
      id: "verified-auto-sync", accountId: ids.account, assignmentType: "full_balance", autoUpdate: true,
    }])); });
    expect(await detail.findByText(/linking is disabled for goals with auto-synced accounts/i)).toBeVisible();
    expect(link).toBeDisabled();
    expect(detail.getByRole("button", { name: "Add Contribution" })).toBeDisabled();

    const refresh = view.hold("Assignments");
    act(() => view.refresh("Assignments"));
    await waitFor(() => expect(view.requests.Assignments).toBe(2));
    await act(async () => { refresh.resolve(ok([])); });
    await waitFor(() => expect(link).toBeEnabled());
    expect(detail.getByRole("button", { name: "Add Contribution" })).toBeEnabled();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

async function openHistory(user: ReturnType<typeof userEvent.setup>) {
  const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
  await user.click(await detail.findByRole("tab", { name: "Transactions" }));
  return { detail, panel: within(detail.getByRole("tabpanel", { name: "Transactions" })) };
}

it.each([
  { section: "Contribution history", workflow: "investment" },
  { section: "Linked transactions", workflow: "investment" },
  { section: "Linked transactions", workflow: "save_up" },
] as const)("distinguishes a cold $section failure from verified empty history for $workflow", async ({ section, workflow }) => {
  const user = userEvent.setup();
  const first = deferredResponse();
  const view = mount(workflow, undefined, { section, response: first });
  try {
    const { panel } = await openHistory(user);
    const status = await panel.findByText(new RegExp("^Checking " + section.toLowerCase()));
    expect(status).toHaveAttribute("role", "status");
    if (section === "Linked transactions") {
      expect(panel.getByRole("button", { name: "Link transaction" })).toBeDisabled();
    }
    const { recovered } = dependent[section];
    expect(panel.queryByText(recovered)).not.toBeInTheDocument();

    await act(async () => { first.resolve(failed(503)); });
    expect(await panel.findByRole("alert")).toHaveTextContent("Unable to verify " + section.toLowerCase());
    expect(panel.queryByText(recovered)).not.toBeInTheDocument();
    const retry = view.hold(section);
    await user.click(panel.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests[section]).toBe(2));
    expect(panel.queryByText(recovered)).not.toBeInTheDocument();
    await act(async () => { retry.resolve(ok([])); });
    expect(await panel.findByText(recovered)).toBeVisible();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

const warmDenials = historySections.flatMap(section => [403, 404].map(status => ({ section, status })));
it.each(warmDenials)("withdraws warm $section on $status and holds denial through failed retry", async ({ section, status }) => {
  const user = userEvent.setup();
  const view = mount("investment");
  try {
    const { detail, panel } = await openHistory(user);
    const sibling = section === "Contribution history" ? "Linked transactions" : "Contribution history";
    const { old, recovered } = dependent[section];
    expect(await panel.findByText(old)).toBeVisible();
    expect(await panel.findByText(dependent[sibling].old)).toBeVisible();
    const add = panel.getByRole("button", { name: "Add Contribution" });
    const link = panel.getByRole("button", { name: "Link transaction" });
    await waitFor(() => {
      expect(add).toBeEnabled();
      expect(link).toBeEnabled();
    });

    const refresh = view.hold(section);
    act(() => view.refresh(section));
    await waitFor(() => {
      expect(view.requests[section]).toBe(2);
      expect(panel.getByText(old)).toBeVisible();
    });
    await act(async () => { refresh.resolve(failed(status)); });
    expect(await panel.findByRole("alert")).toHaveTextContent("Unable to verify " + section.toLowerCase());
    if (status === 403) await waitFor(() => expect(view.retrySession).toHaveBeenCalledTimes(1));
    else expect(view.retrySession).not.toHaveBeenCalled();
    expect(panel.queryByText(/Synthetic private error detail/)).not.toBeInTheDocument();
    expect(panel.queryByText(recovered)).not.toBeInTheDocument();
    expect(panel.getByText(dependent[sibling].old)).toBeVisible();
    expect(add).toBeEnabled();
    if (section === "Linked transactions") {
      expect(link).toBeDisabled();
      expect(panel.queryByRole("button", { name: "Unlink" })).not.toBeInTheDocument();
      expect(panel.queryByRole("button", { name: /View transactions for Former linked deposit/ })).not.toBeInTheDocument();
    } else {
      expect(link).toBeEnabled();
      expect(panel.getByRole("button", { name: "Unlink" })).toBeEnabled();
    }

    await user.click(detail.getByRole("tab", { name: "Overview" }));
    expect(detail.getByRole("heading", { name: view.goal.name })).toBeVisible();
    await user.click(detail.getByRole("tab", { name: "Transactions" }));
    const history = within(detail.getByRole("tabpanel", { name: "Transactions" }));
    const counts = { ...view.requests };
    const unavailable = view.hold(section);
    await user.click(history.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests[section]).toBe(3));
    expect(history.queryByText(old)).not.toBeInTheDocument();
    if (section === "Linked transactions") {
      expect(history.getByRole("button", { name: "Link transaction" })).toBeDisabled();
      expect(history.queryByRole("button", { name: "Unlink" })).not.toBeInTheDocument();
    }
    await act(async () => { unavailable.resolve(failed(503)); });
    expect(await history.findByRole("alert")).toHaveTextContent("Unable to verify " + section.toLowerCase());
    expect(history.queryByText(old)).not.toBeInTheDocument();
    expect(history.queryByText(recovered)).not.toBeInTheDocument();
    expect(history.getByText(dependent[sibling].old)).toBeVisible();

    const recovery = view.hold(section);
    await user.click(history.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests[section]).toBe(4));
    await act(async () => { recovery.resolve(ok([])); });
    expect(await history.findByText(recovered)).toBeVisible();
    expect(history.queryByText(old)).not.toBeInTheDocument();
    expect(history.getByText(dependent[sibling].old)).toBeVisible();
    expect(history.getByRole("button", { name: "Add Contribution" })).toBeEnabled();
    expect(history.getByRole("button", { name: "Link transaction" })).toBeEnabled();
    expect(view.requests).toEqual({ ...counts, [section]: 4 });
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it.each([
  { section: "Assignments", workflow: "save_up", tab: "Assignments" },
  { section: "Activity", workflow: "save_up", tab: "Activity" },
  { section: "Transfers", workflow: "save_up", tab: "Transfers" },
  { section: "Payments", workflow: "pay_down", tab: "Payments" },
  { section: "Contribution history", workflow: "investment", tab: "Transactions" },
  { section: "Linked transactions", workflow: "investment", tab: "Transactions" },
] as const)("retains warm $section through background and 503 with source-based write gating", async ({ section, workflow, tab }) => {
  const user = userEvent.setup();
  const view = mount(workflow);
  const { old, recovered } = dependent[section];
  try {
    const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
    const select = async (name: string) => {
      await user.click(await detail.findByRole("tab", { name }));
      return within(detail.getByRole("tabpanel", { name }));
    };
    let panel = await select(tab);
    expect(await panel.findByText(old)).toBeVisible();

    if (section === "Assignments") {
      // The placeholder ignores the pointer, so click the control around it.
      const accountPicker = panel.getAllByRole("combobox").find(control => control.textContent === "Select account");
      if (!accountPicker) throw new Error("Expected the assignment account picker");
      await user.click(accountPicker);
      await user.click(await screen.findByRole("option", { name: "Available cash" }));
      expect(panel.getByRole("button", { name: "Assign" })).toBeEnabled();
      expect(panel.getByRole("button", { name: "Remove" })).toBeEnabled();
    }
    if (section === "Linked transactions") {
      await waitFor(() => expect(panel.getByRole("button", { name: "Link transaction" })).toBeEnabled());
      expect(panel.getByRole("button", { name: "Unlink" })).toBeEnabled();
    }

    const expectBlocked = (button: HTMLElement | null) => {
      if (button) expect(button).toBeDisabled();
    };
    const expectLocalGates = () => {
      if (section === "Assignments") {
        expectBlocked(panel.queryByRole("button", { name: "Assign" }));
        expectBlocked(panel.queryByRole("button", { name: "Remove" }));
      }
      if (section === "Linked transactions") {
        expect(panel.getByRole("button", { name: "Link transaction" })).toBeDisabled();
        expectBlocked(panel.queryByRole("button", { name: "Unlink" }));
        expect(panel.getByRole("button", { name: "Add Contribution" })).toBeEnabled();
      }
      if (section === "Contribution history") {
        expect(panel.getByRole("button", { name: "Link transaction" })).toBeEnabled();
        expect(panel.getByRole("button", { name: "Unlink" })).toBeEnabled();
      }
    };

    const before = { ...view.requests };
    const refresh = view.hold(section);
    act(() => view.refresh(section));
    await waitFor(() => {
      expect(view.requests[section]).toBe(2);
      expect(panel.getByRole("status")).toBeVisible();
      expect(panel.getByText(old)).toBeVisible();
      expectLocalGates();
    });

    await act(async () => { refresh.resolve(failed(503)); });
    expect(await panel.findByRole("alert")).toHaveTextContent(/unable to verify/i);
    expect(panel.getByText(old)).toBeVisible();
    expect(panel.queryByText(/Synthetic private error detail/)).not.toBeInTheDocument();
    expectLocalGates();

    if (section === "Assignments") {
      const overview = await select("Overview");
      expect(overview.getByRole("button", { name: "Add Contribution" })).toBeDisabled();
      const transactions = await select("Transactions");
      expect(transactions.getByRole("button", { name: "Link transaction" })).toBeDisabled();
      panel = await select(tab);
      expect(panel.getByText(old)).toBeVisible();
      expectLocalGates();
    }

    const retry = view.hold(section);
    await user.click(panel.getByRole("button", { name: "Try again" }));
    await waitFor(() => {
      expect(view.requests[section]).toBe(3);
      expect(panel.getByText(old)).toBeVisible();
      expectLocalGates();
    });

    await act(async () => {
      retry.resolve(section === "Contribution history" || section === "Linked transactions"
        ? ok([]) : readResponse(section, true));
    });
    expect(await panel.findByText(recovered)).toBeVisible();
    expect(panel.queryByText(old)).not.toBeInTheDocument();
    if (section === "Assignments") {
      expect(panel.getByRole("button", { name: "Assign" })).toBeEnabled();
      expect(panel.getByRole("button", { name: "Remove" })).toBeEnabled();
      expect((await select("Overview")).getByRole("button", { name: "Add Contribution" })).toBeEnabled();
      expect((await select("Transactions")).getByRole("button", { name: "Link transaction" })).toBeEnabled();
    }
    if (section === "Linked transactions") {
      expect(panel.getByRole("button", { name: "Link transaction" })).toBeEnabled();
    }
    expect(view.requests).toEqual({ ...before, [section]: 3 });
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("retires warm history on 401 before a fresh session can retry and recover", async () => {
  const user = userEvent.setup();
  const view = mount("investment");
  const section = "Linked transactions";
  const { old, recovered } = dependent[section];
  try {
    const initial = await openHistory(user);
    expect(await initial.panel.findByText(old)).toBeVisible();
    const denial = view.hold(section);
    act(() => view.refresh(section));
    await waitFor(() => expect(view.requests[section]).toBe(2));
    await act(async () => { denial.resolve(failed(401)); });
    await waitFor(() => expect(view.retrySession).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: /^Goal details$/ })).not.toBeInTheDocument());

    const firstNewSessionRead = view.hold(section);
    await act(async () => view.resumeSession());
    const { detail, panel } = await openHistory(user);
    await waitFor(() => expect(view.requests[section]).toBe(3));
    expect(panel.queryByText(old)).not.toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Link transaction" })).toBeDisabled();
    await act(async () => { firstNewSessionRead.resolve(failed(503)); });
    expect(await panel.findByRole("alert")).toHaveTextContent(/unable to verify linked transactions/i);

    await user.click(detail.getByRole("tab", { name: "Overview" }));
    await user.click(detail.getByRole("tab", { name: "Transactions" }));
    const current = within(detail.getByRole("tabpanel", { name: "Transactions" }));
    const failedRetry = view.hold(section);
    await user.click(current.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests[section]).toBe(4));
    await act(async () => { failedRetry.resolve(failed(503)); });
    expect(await current.findByRole("alert")).toHaveTextContent(/unable to verify linked transactions/i);
    expect(current.queryByText(old)).not.toBeInTheDocument();
    expect(current.getByRole("button", { name: "Link transaction" })).toBeDisabled();
    expect(current.queryByRole("button", { name: "Unlink" })).not.toBeInTheDocument();

    const success = view.hold(section);
    await user.click(current.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests[section]).toBe(5));
    await act(async () => { success.resolve(ok([])); });
    expect(await current.findByText(recovered)).toBeVisible();
    expect(current.getByRole("button", { name: "Link transaction" })).toBeEnabled();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

it("preserves a link draft through a failed history refresh and excludes newly verified links", async () => {
  const user = userEvent.setup();
  const view = mount("investment");
  try {
    const { panel } = await openHistory(user);
    const openLink = panel.getByRole("button", { name: "Link transaction" });
    await waitFor(() => expect(openLink).toBeEnabled());
    await user.click(openLink);
    const dialog = await screen.findByRole("dialog", { name: /^Link a transaction$/ });
    const draft = within(dialog);
    expect(await draft.findByText(otherLinkable.name, { exact: true })).toBeVisible();
    const [firstCandidate] = draft.getAllByRole("checkbox");
    const [, otherAmount] = draft.getAllByRole("spinbutton");
    await user.click(firstCandidate);
    await user.type(otherAmount, "6.25");
    expect(draft.getByRole("button", { name: "Link selected" })).toBeEnabled();

    const refresh = view.hold("Linked transactions");
    act(() => view.refresh("Linked transactions"));
    await waitFor(() => {
      expect(view.requests["Linked transactions"]).toBe(2);
      expectLinkWritesBlocked(draft);
    });
    await act(async () => { refresh.resolve(failed(503)); });
    expect(await draft.findByRole("alert")).toHaveTextContent("Unable to verify linked transactions");
    expect(screen.getByRole("dialog", { name: /^Link a transaction$/ })).toBe(dialog);
    expect(draft.queryByText(linkable.name, { exact: true })).not.toBeInTheDocument();

    const retry = view.hold("Linked transactions");
    await user.click(draft.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.requests["Linked transactions"]).toBe(3));
    await act(async () => { retry.resolve(ok([goalLink(linkable)])); });
    expect(await draft.findByText(otherLinkable.name, { exact: true })).toBeVisible();
    expect(draft.queryByText(linkable.name, { exact: true })).not.toBeInTheDocument();
    expect(draft.getByRole("spinbutton")).toHaveValue(6.25);
    expect(draft.getByRole("button", { name: "Link selected" })).toBeDisabled();
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});

function expectLinkWritesBlocked(draft: ReturnType<typeof within>) {
  const controls = draft.queryAllByRole("button", { name: /^(Link|Link selected)$/ });
  for (const control of controls) expect(control).toBeDisabled();
  return controls;
}

it.each([200, 403])("keeps the single-link form mounted through a held history response (%i)", async status => {
  const user = userEvent.setup();
  const acknowledgement = deferredResponse();
  const view = mount("investment", undefined, undefined, acknowledgement);
  const section = "Linked transactions";
  const writePath = "/api/goals/" + ids.goal + "/transactions";
  try {
    const { panel } = await openHistory(user);
    const openLink = panel.getByRole("button", { name: "Link transaction" });
    await waitFor(() => expect(openLink).toBeEnabled());
    await user.click(openLink);
    const dialog = await screen.findByRole("dialog", { name: /^Link a transaction$/ });
    const draft = within(dialog);
    expect(await draft.findByText(otherLinkable.name, { exact: true })).toBeVisible();
    expect(draft.queryByText(formerLinked.name, { exact: true })).not.toBeInTheDocument();

    const [, otherCandidate] = draft.getAllByRole("checkbox");
    const [, otherAmount] = draft.getAllByRole("spinbutton");
    const [firstLink] = draft.getAllByRole("button", { name: /^Link$/ });
    await user.click(otherCandidate);
    await user.type(otherAmount, "6.25");
    expect(draft.getByRole("button", { name: "Link selected" })).toBeEnabled();

    const refresh = view.hold(section);
    await user.click(firstLink);
    await waitFor(() => expect(view.writes).toEqual(["POST " + writePath]));
    expect(view.linkPosts).toEqual([{
      transactionId: linkable.id, linkType: "contribution", amount: money("12.00"),
    }]);
    expect(view.requests[section]).toBe(1);

    const search = draft.getByRole("textbox", { name: "Search transactions" });
    await user.type(search, "in");
    const scroller = dialog.querySelector<HTMLElement>(".overflow-y-auto");
    if (!scroller) throw new Error("The transaction candidate list has no scroll container");
    scroller.scrollTop = 96;
    expect(search).toHaveFocus();

    await act(async () => {
      acknowledgement.resolve(Response.json({
        success: true, data: { goal: view.linkedGoal, link: goalLink(linkable) },
      }, { status: 201 }));
    });
    await waitFor(() => expect(view.requests[section]).toBe(2));
    expect(await draft.findByText(/Checking linked transactions/i)).toHaveAttribute("role", "status");
    expect(screen.getByRole("dialog", { name: /^Link a transaction$/ })).toBe(dialog);
    expect(draft.getByRole("textbox", { name: "Search transactions" })).toBe(search);
    expect(search).toHaveValue("in");
    expect(search).toHaveFocus();
    expect(dialog.querySelector(".overflow-y-auto")).toBe(scroller);
    expect(scroller.scrollTop).toBe(96);
    expect(draft.getByText(otherLinkable.name, { exact: true })).toBeVisible();
    expect(draft.getByRole("button", { name: "Link selected" })).toBeDisabled();
    for (const control of draft.getAllByRole("button", { name: /^Link$/ })) expect(control).toBeDisabled();
    expect(draft.queryByText(formerLinked.name, { exact: true })).not.toBeInTheDocument();

    await act(async () => {
      for (const control of expectLinkWritesBlocked(draft)) control.click();
    });
    expect(view.writes).toEqual(["POST " + writePath]);

    const acceptedHistory = () => ok([goalLink(formerLinked), goalLink(linkable)]);
    if (status === 403) {
      await act(async () => { refresh.resolve(failed(403)); });
      await waitFor(() => expect(view.retrySession).toHaveBeenCalledTimes(1));
      expect(await draft.findByRole("alert")).toHaveTextContent("Unable to verify linked transactions");
      expect(draft.getByRole("textbox", { name: "Search transactions" })).toBe(search);
      expect(dialog.querySelector(".overflow-y-auto")).toBe(scroller);
      expect(draft.queryByText(otherLinkable.name, { exact: true })).not.toBeInTheDocument();
      expect(draft.queryByText(linkable.name, { exact: true })).not.toBeInTheDocument();
      expectLinkWritesBlocked(draft);
      expect(view.writes).toEqual(["POST " + writePath]);

      const retry = view.hold(section);
      await user.click(draft.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(view.requests[section]).toBe(3));
      expect(draft.queryByText(otherLinkable.name, { exact: true })).not.toBeInTheDocument();
      expectLinkWritesBlocked(draft);
      await act(async () => { retry.resolve(acceptedHistory()); });
    } else {
      await act(async () => { refresh.resolve(acceptedHistory()); });
    }

    await waitFor(() => {
      expect(draft.getByText(otherLinkable.name, { exact: true })).toBeVisible();
      expect(draft.queryByText(linkable.name, { exact: true })).not.toBeInTheDocument();
      expect(draft.queryByText(formerLinked.name, { exact: true })).not.toBeInTheDocument();
      expect(draft.getByRole("button", { name: /^Link$/ })).toBeEnabled();
      expect(draft.getByRole("button", { name: "Link selected" })).toBeEnabled();
    });
    expect(draft.getByRole("textbox", { name: "Search transactions" })).toBe(search);
    expect(search).toHaveValue("in");
    expect(dialog.querySelector(".overflow-y-auto")).toBe(scroller);
    expect(draft.getByRole("spinbutton")).toHaveValue(6.25);
    expect(draft.getByRole("checkbox")).toBeChecked();
    expect(view.requests[section]).toBe(status === 403 ? 3 : 2);
    expect(view.writes).toEqual(["POST " + writePath]);
  } finally {
    acknowledgement.resolve(failed(503));
    view.dispose();
  }
});

it.each([
  { description: "null", payload: { success: true, data: null } },
  { description: "missing", payload: { success: true } },
])("withholds the chooser after a 200 with $description candidates and recovers on retry", async ({ payload }) => {
  const user = userEvent.setup();
  const view = mount("investment");
  try {
    const { panel } = await openHistory(user);
    const openLink = panel.getByRole("button", { name: "Link transaction" });
    await waitFor(() => expect(openLink).toBeEnabled());
    await user.click(openLink);
    const dialog = await screen.findByRole("dialog", { name: /^Link a transaction$/ });
    const draft = within(dialog);
    expect(await draft.findByText(otherLinkable.name, { exact: true })).toBeVisible();
    const [, otherCandidate] = draft.getAllByRole("checkbox");
    const [, otherAmount] = draft.getAllByRole("spinbutton");
    await user.click(otherCandidate);
    await user.type(otherAmount, "6.25");
    expect(draft.getByRole("button", { name: "Link selected" })).toBeEnabled();

    const search = draft.getByRole("textbox", { name: "Search transactions" });
    await user.type(search, "in");
    const scroller = dialog.querySelector(".overflow-y-auto");
    expect(scroller).not.toBeNull();
    const dependentRequests = { ...view.requests };
    expect(view.candidateReadCount()).toBe(1);

    const malformed = view.holdCandidates();
    act(() => view.refreshCandidates());
    await waitFor(() => expect(view.candidateReadCount()).toBe(2));
    await act(async () => { malformed.resolve(Response.json(payload)); });
    expect(await draft.findByRole("alert")).toHaveTextContent("Unable to verify transactions available to link.");
    expect(draft.queryByText(linkable.name, { exact: true })).not.toBeInTheDocument();
    expect(draft.queryByText(otherLinkable.name, { exact: true })).not.toBeInTheDocument();
    expect(draft.getByRole("textbox", { name: "Search transactions" })).toBe(search);
    expect(search).toHaveValue("in");
    expect(dialog.querySelector(".overflow-y-auto")).toBe(scroller);
    await act(async () => {
      for (const control of expectLinkWritesBlocked(draft)) control.click();
    });
    expect(view.writes).toEqual([]);

    const retry = view.holdCandidates();
    await user.click(draft.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(view.candidateReadCount()).toBe(3));
    expect(draft.queryByText(otherLinkable.name, { exact: true })).not.toBeInTheDocument();
    expectLinkWritesBlocked(draft);
    await act(async () => { retry.resolve(transactionPage([otherLinkable])); });

    expect(await draft.findByText(otherLinkable.name, { exact: true })).toBeVisible();
    expect(draft.queryByText(linkable.name, { exact: true })).not.toBeInTheDocument();
    expect(draft.queryByRole("alert")).not.toBeInTheDocument();
    expect(draft.queryByRole("button", { name: "Try again" })).not.toBeInTheDocument();
    expect(draft.getByRole("textbox", { name: "Search transactions" })).toBe(search);
    expect(search).toHaveValue("in");
    expect(dialog.querySelector(".overflow-y-auto")).toBe(scroller);
    expect(draft.getByRole("spinbutton")).toHaveValue(6.25);
    expect(draft.getByRole("checkbox")).toBeChecked();
    expect(draft.getByRole("button", { name: /^Link$/ })).toBeEnabled();
    expect(draft.getByRole("button", { name: "Link selected" })).toBeEnabled();
    expect(view.requests).toEqual(dependentRequests);
    expect(view.writes).toEqual([]);
  } finally {
    view.dispose();
  }
});
