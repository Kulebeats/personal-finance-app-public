import { Suspense, type ReactNode } from "react";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { Router as WouterRouter } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { SessionStatus } from "@shared/session-status";
import { Router } from "@/App";
import { SettingsProvider } from "@/contexts/SettingsContext";
import type { GoalWire } from "@/features/goals/goalMoney";
import { goalKeys, type GoalsSummaryResponse } from "@/hooks/useGoals";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import {
  activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime,
} from "@/lib/operation-lifetime";
import GoalsWidget from "../GoalsWidget";

const session = vi.hoisted(() => ({ current: null as {
  status: SessionStatus;
  lifetime: { key: string; operation: OperationLifetime; client: QueryClient };
} | null }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => session.current }));
vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <main>{children}</main> }));
// Use the actual route table and widget without mounting the unrelated dashboard cards.
vi.mock("@/pages/Dashboard", async () => ({ default: (await import("../GoalsWidget")).default }));

const subject = "11111111-1111-4111-8111-111111111111";
const household = "22222222-2222-4222-8222-222222222222";
const summaryPath = "/api/goals/summary";
const expectedRead = { method: "GET", credentials: "include", subject, household };
const investmentsPath = "/investments?tab=grz&section=goals";
const emptyMessage = "No goals yet";
const scopedLabel = "Visible progress only";
const saved = "$90.071.992.547.409,93";
const activityName = "Emergency reserve";
const money = (amount: string, currency = "USD") => ({ amount, currency });
const zero = money("0.00");

const empty: GoalsSummaryResponse = {
  saveUp: { total: 0, onTrack: 0, behind: 0, atRisk: 0, completed: 0,
    totalSaved: zero, totalTarget: zero, overallProgress: 0 },
  payDown: { total: 0, onTrack: 0, behind: 0, totalDebt: zero, totalPaid: zero, projectedInterest: zero },
  investment: { total: 0, totalSaved: zero, totalTarget: zero },
  recentActivity: [], upcomingMilestones: [],
};

const investment = {
  total: 1, totalSaved: money("1234567.89"), totalTarget: money("2345678.90"),
};
const investmentOnly: GoalsSummaryResponse = {
  ...empty, investment,
  recentActivity: [{ goalId: "retirement-goal", goalName: "Retirement portfolio", amount: null,
    activityType: "contribution_added", createdAt: null }],
};
const mixed: GoalsSummaryResponse = {
  ...empty,
  saveUp: { ...empty.saveUp, total: 2, onTrack: 1, overallProgress: 50,
    totalSaved: money("90071992547409.93"), totalTarget: money("180143985094819.86") },
  payDown: { ...empty.payDown, total: 1, totalPaid: money("200.00"), totalDebt: money("800.00"), behind: 1 },
  investment: { ...investment, total: 3 },
  recentActivity: [{ goalId: "reserve-goal", goalName: activityName, amount: money("25.75", "EUR"),
    activityType: "contribution_added", createdAt: null }],
};

const investmentGoal: GoalWire = {
  id: "retirement-goal", householdId: household, type: "investment", name: "Retirement portfolio", currency: "USD",
  currentAmount: money("250.00"), targetAmount: money("950.25"), progressAvailability: "available", status: "on_track",
  isCompleted: false, isArchived: false, startDate: "2026-10-01", createdAt: "2026-10-01", updatedAt: "2026-10-01",
};

const envelope = (data: unknown) => Response.json({ success: true, data });
let wasOnline: boolean;
let documentClass: string;

// The route loads this page on demand; its first load alone can outlast a findBy.
beforeAll(async () => { await import("@/pages/Investments"); });

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  documentClass = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  session.current?.lifetime.client.clear();
  retireOperationLifetime();
  session.current = null;
  onlineManager.setOnline(wasOnline);
  setCalendarTimeZone(null);
  document.documentElement.className = documentClass;
  vi.unstubAllGlobals();
});

function setup(data: GoalsSummaryResponse, path?: string) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  const operation = createOperationLifetime({ subject, household });
  activateOperationLifetime(operation);
  session.current = {
    status: { state: "ready", subject: { id: subject, email: "goals@example.invalid", displayName: "Synthetic user" },
      household: { id: household, role: "owner" } },
    lifetime: { key: "signed-goals-reader", operation, client },
  };
  const summary = vi.fn(async (_request: typeof expectedRead) => envelope(data));
  const investmentGoals = vi.fn(async (_path: string) => envelope([investmentGoal]));
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
    if (url.pathname === summaryPath) {
      const headers = new Headers(init?.headers);
      return summary({ method, credentials: init?.credentials ?? "", subject: headers.get("x-capital-subject") ?? "",
        household: headers.get("x-capital-household") ?? "" });
    }
    if (url.pathname === "/api/settings/display") return envelope({ settings: {
      userId: subject, currency: "ZMW", numberFormat: "EU", theme: "light", timezone: "Africa/Lusaka",
    } });
    if (url.pathname === "/api/goals") return investmentGoals(url.pathname + url.search);
    if (url.pathname === "/api/investments/portfolio/summary") {
      return envelope({ totalValue: money("0.00", "ZMW"), holdingsCount: 0 });
    }
    if (url.pathname === "/api/investments/analytics/performance") return Response.json([]);
    if (["/api/investments/holdings", "/api/investments/securities", "/api/grz/bonds", "/api/grz/tbills", "/api/accounts",
      "/api/goals/available-funds", "/api/goals/images"].includes(url.pathname)) return envelope([]);
    throw new Error(`Unexpected GET ${url.pathname}`);
  });
  const location = memoryLocation({ path: path ?? "/", record: true });
  const mount = () => render(
    <QueryClientProvider client={client}>
      <WouterRouter hook={location.hook} searchHook={location.searchHook}>
        <SettingsProvider>
          {path === undefined ? <GoalsWidget /> : <Suspense fallback={<p>Loading page…</p>}><Router /></Suspense>}
        </SettingsProvider>
      </WouterRouter>
    </QueryClientProvider>,
  );
  return { client, location, summary, investmentGoals, mount, user: userEvent.setup() };
}

it.each([
  { data: investmentOnly, linkName: "1 investment goal" },
  { data: mixed, linkName: "3 investment goals" },
])("opens the real Goals & Projection section from $linkName", async ({ data, linkName }) => {
  const { location, mount, user, summary, investmentGoals } = setup(data, "/");
  mount();
  const link = await screen.findByRole("link", { name: linkName });
  expect(link).toHaveAttribute("href", investmentsPath);
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
  expect(screen.queryByText(/1[.,]234[.,]567|2[.,]345[.,]678/)).not.toBeInTheDocument();
  expect(screen.getByRole("link", { name: "View saving and debt goals" })).toHaveAttribute("href", "/goals");
  if (data === mixed) {
    expect(screen.getByRole("link", { name: "View Save Up goals" })).toHaveAttribute("href", "/goals");
    expect(screen.getByRole("link", { name: "View Pay Down goals" })).toHaveAttribute("href", "/goals?tab=pay_down");
    expect(screen.getByRole("link", { name: /emergency reserve/i })).toHaveAttribute("href", "/goals/reserve-goal");
  } else {
    const activity = screen.getByRole("link", { name: /retirement portfolio/i });
    expect(activity).toHaveAttribute("href", "/goals/retirement-goal");
    expect(within(activity).getByText("Contribution")).toBeVisible();
    expect(activity).not.toHaveTextContent(/[€$K]\s*\d/);
  }

  await user.click(link);

  expect(await screen.findByRole("tab", { name: "Government (GRZ)", selected: true })).toBeVisible();
  const section = within(screen.getByRole("tabpanel", { name: "Goals & Projection" }));
  expect(screen.getByRole("tab", { name: "Goals & Projection", selected: true })).toBeVisible();
  expect(section.getByText("Investment Projection")).toBeVisible();
  expect(await section.findByRole("heading", { name: investmentGoal.name })).toBeVisible();
  expect(location.history?.at(-1)).toBe(investmentsPath);
  expect(summary.mock.calls).toEqual([[expectedRead]]);
  expect(investmentGoals.mock.calls).toEqual([["/api/goals?includeCompleted=true&type=investment"]]);
});

it("keeps Holdings and Bonds as defaults and allows manual GRZ tab changes", async () => {
  const { investmentGoals, mount, user } = setup(empty, "/investments");
  mount();
  expect(await screen.findByRole("tab", { name: "Holdings", selected: true })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Government (GRZ)" }));
  expect(screen.getByRole("tab", { name: "Government Bonds", selected: true })).toBeVisible();
  expect(await screen.findByText(/No bonds found/)).toBeVisible();
  expect(investmentGoals).not.toHaveBeenCalled();

  await user.click(screen.getByRole("tab", { name: "Treasury Bills" }));
  expect(screen.getByRole("tab", { name: "Treasury Bills", selected: true })).toBeVisible();
  expect(await screen.findByText(/No T-Bills found/)).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Goals & Projection" }));
  expect(await screen.findByRole("heading", { name: investmentGoal.name })).toBeVisible();
  await user.click(screen.getByRole("tab", { name: "Government Bonds" }));
  expect(screen.getByRole("tab", { name: "Government Bonds", selected: true })).toBeVisible();
  expect(screen.queryByRole("heading", { name: investmentGoal.name })).not.toBeInTheDocument();
});

function expectSummaryWithdrawn() {
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
  expect(screen.queryByText(saved)).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /investment goals?$/i })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: /emergency reserve/i })).not.toBeInTheDocument();
}

it("withdraws a refused cached summary and asks the same GET to recover", async () => {
  const { client, mount, summary, user } = setup(mixed);
  mount();
  expect(await screen.findByText(saved)).toBeVisible();
  expect(screen.getByRole("link", { name: "3 investment goals" })).toBeVisible();
  const recovery = Promise.withResolvers<Response>();
  summary.mockResolvedValueOnce(Response.json({ success: false, error: {
    code: "FORBIDDEN", message: "private upstream diagnostics",
  } }, { status: 403 })).mockReturnValueOnce(recovery.promise);
  await act(async () => { await client.invalidateQueries({ queryKey: goalKeys.summary(), exact: true }); });
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Unable to load goals");
  expect(screen.queryByText("private upstream diagnostics")).not.toBeInTheDocument();
  expectSummaryWithdrawn();

  await user.click(within(alert).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(summary.mock.calls).toEqual([[expectedRead], [expectedRead], [expectedRead]]));
  expect(client.getQueryState(goalKeys.summary())?.fetchStatus).toBe("fetching");
  expectSummaryWithdrawn();
  await act(async () => recovery.resolve(envelope(investmentOnly)));
  expect(await screen.findByRole("link", { name: "1 investment goal" })).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByText(saved)).not.toBeInTheDocument();
});

it("shows a confirmed empty result only after the cold paused read reconnects and finishes", async () => {
  const { client, mount, summary } = setup(empty);
  const pending = Promise.withResolvers<Response>();
  summary.mockReturnValueOnce(pending.promise);
  onlineManager.setOnline(false);
  mount();
  await waitFor(() => expect(client.getQueryState(goalKeys.summary())?.fetchStatus).toBe("paused"));
  expect(await screen.findByRole("status")).toHaveTextContent("Waiting for connection");
  expectSummaryWithdrawn();
  expect(summary).not.toHaveBeenCalled();

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(summary.mock.calls).toEqual([[expectedRead]]));
  expect(client.getQueryState(goalKeys.summary())?.fetchStatus).toBe("fetching");
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Loading goals"));
  expectSummaryWithdrawn();
  await act(async () => pending.resolve(envelope(empty)));
  expect(await screen.findByText(emptyMessage)).toBeVisible();
  expect(screen.getByRole("link", { name: "Create your first goal" })).toHaveAttribute("href", "/goals");
});

it.each([
  { partial: "Save Up", complete: "Pay Down", percent: "20%", allExcluded: false,
    data: { ...mixed, saveUp: { ...mixed.saveUp, excludedCount: 1 } } },
  { partial: "Pay Down", complete: "Save Up", percent: "50%", allExcluded: true, data: { ...mixed,
    payDown: { ...mixed.payDown, totalPaid: zero, totalDebt: zero, excludedCount: 1 } } },
])("shows the $partial exchange-rate exclusion without suppressing the $complete percentage", async (test) => {
  setup(test.data).mount();
  const warning = `${test.partial} totals are partial because exchange rates are unavailable for some goals.`;
  expect(await screen.findByText(warning)).toBeVisible();
  expect(screen.getByText(scopedLabel)).toBeVisible();
  const affected = within(screen.getByRole("link", { name: `View ${test.partial} goals` }));
  expect(affected.queryByText(/\d+%/)).not.toBeInTheDocument();
  const complete = within(screen.getByRole("link", { name: `View ${test.complete} goals` }));
  expect(complete.getByText(test.percent)).toBeVisible();
  if (test.allExcluded) {
    expect(screen.getByText("Totals unavailable")).toBeVisible();
    expect(screen.queryByText(/\$0[.,]00/)).not.toBeInTheDocument();
  }
  expect(await screen.findByText(saved)).toBeVisible();
  expect(screen.getByText("of $180.143.985.094.819,86")).toBeVisible();
  expect(screen.getByRole("link", { name: "3 investment goals" })).toBeVisible();
  const activity = screen.getByRole("link", { name: /emergency reserve/i });
  expect(within(activity).getByText("+€25,75")).toBeVisible();
});

it("does not invent a zero for an invalid saved amount and preserves a real zero when the data is known", async () => {
  const malformed = { ...mixed, saveUp: { ...mixed.saveUp, totalSaved: money("invalid") } };
  const { client, summary, mount } = setup(malformed);
  mount();
  expect(await screen.findByText("$200,00")).toBeVisible();
  expect(screen.getByText("Totals unavailable")).toBeVisible();
  expect(screen.queryByText(/invalid|[$K]0[.,]00/)).not.toBeInTheDocument();

  summary.mockResolvedValueOnce(envelope({ ...mixed, saveUp: { ...mixed.saveUp, totalSaved: zero, overallProgress: 0 } }));
  await act(async () => { await client.invalidateQueries({ queryKey: goalKeys.summary(), exact: true }); });
  expect(await screen.findByText("$0,00")).toBeVisible();
  expect(within(screen.getByRole("link", { name: "View Save Up goals" })).getByText("0%")).toBeVisible();
});
