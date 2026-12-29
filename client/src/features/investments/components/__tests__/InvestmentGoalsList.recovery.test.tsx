import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import type { GoalWire } from "@/features/goals/goalMoney";
import { goalKeys } from "@/hooks/useGoals";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { InvestmentGoalsList } from "../InvestmentGoalsList";

const identity = { subject: "goal-reader", household: "goal-household" };
const goalsUrl = "/api/goals?includeCompleted=true&type=investment";
const listKey = goalKeys.list({ type: "investment", includeCompleted: true });
const privateDetail = "private upstream diagnostics";
const emptyMessage = "No investment goals found.";
const money = (amount: string) => ({ amount, currency: "USD" });

const goal: GoalWire = {
  id: "retirement-goal", householdId: identity.household, name: "Retirement portfolio", type: "investment",
  currency: "USD", currentAmount: money("250.00"), targetAmount: money("950.25"), status: "on_track",
  progressAvailability: "available", isCompleted: false, isArchived: false,
  createdAt: "2026-02-01", startDate: "2026-02-01", updatedAt: "2026-02-01", targetDate: "2031-04-01",
};
const zero: GoalWire = { ...goal, id: "fresh-goal", name: "Education portfolio", currentAmount: money("0.00") };
const envelope = (data: unknown) => Response.json({ success: true, data });
const refuse = (status: 403 | 503) => Response.json({
  success: false, error: { code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: privateDetail },
}, { status });
const expectedGet = { method: "GET", path: goalsUrl, credentials: "include", ...identity };

let client: QueryClient | undefined;
let previousOnline: boolean;
let documentClass: string;

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  activateOperationLifetime(createOperationLifetime(identity));
  documentClass = document.documentElement.className;
});

afterEach(() => {
  cleanup();
  client?.clear();
  client = undefined;
  retireOperationLifetime();
  onlineManager.setOnline(previousOnline);
  setCalendarTimeZone(null);
  document.documentElement.className = documentClass;
  vi.unstubAllGlobals();
});

function setup(initial: unknown = [goal]) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } });
  client = queryClient;
  const goals = vi.fn(async (_request: typeof expectedGet) => envelope(initial));
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    if (method !== "GET") throw new Error(`Unexpected write to ${url.pathname}`);
    if (url.pathname === "/api/goals") {
      const headers = new Headers(init?.headers);
      return goals({ method, path: url.pathname + url.search, credentials: init?.credentials ?? "",
        subject: headers.get("x-capital-subject") ?? "", household: headers.get("x-capital-household") ?? "" });
    }
    if (url.pathname === "/api/settings/display") {
      return envelope({ settings: {
        userId: identity.subject, currency: "ZMW", numberFormat: "EU", theme: "light", timezone: "Africa/Lusaka",
      } });
    }
    if (["/api/accounts", "/api/goals/available-funds", "/api/goals/images"].includes(url.pathname)) return envelope([]);
    throw new Error(`Unexpected GET ${url.pathname}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const mount = () => render(
    <QueryClientProvider client={queryClient}>
      <SettingsProvider><InvestmentGoalsList /></SettingsProvider>
    </QueryClientProvider>,
  );
  return { queryClient, goals, fetcher, mount, user: userEvent.setup() };
}

function expectNoGoalProgress() {
  expect(screen.queryByText(goal.name)).not.toBeInTheDocument();
  expect(screen.queryByText("$250,00 / $950,25")).not.toBeInTheDocument();
  expect(screen.queryByRole("progressbar", { hidden: true })).not.toBeInTheDocument();
  expect(screen.queryByText(emptyMessage)).not.toBeInTheDocument();
}

async function findReadAlert() {
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Unable to load investment goals");
  expect(screen.queryByText(privateDetail)).not.toBeInTheDocument();
  expectNoGoalProgress();
  return within(alert);
}

it("offers a real goals retry after the initial read fails and shows empty only after a successful response", async () => {
  const { goals, mount, user } = setup([]);
  goals.mockResolvedValueOnce(refuse(503));
  mount();

  await user.click((await findReadAlert()).getByRole("button", { name: "Try again" }));

  expect(await screen.findByText(emptyMessage)).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(goals.mock.calls).toEqual([[expectedGet], [expectedGet]]);
});

it("withdraws cached names and amounts after a refusal and through a pending retry", async () => {
  const { queryClient, goals, mount, user } = setup();
  mount();
  expect(await screen.findByText("$250,00 / $950,25")).toBeVisible();
  expect(screen.getByText(goal.name)).toBeVisible();

  const recovery = Promise.withResolvers<Response>();
  goals.mockResolvedValueOnce(refuse(403)).mockReturnValueOnce(recovery.promise);
  await act(async () => { await queryClient.invalidateQueries({ queryKey: listKey, exact: true }); });
  await user.click((await findReadAlert()).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(goals).toHaveBeenCalledTimes(3));
  expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
  await waitFor(() => expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled());
  expectNoGoalProgress();

  await act(async () => recovery.resolve(envelope([zero])));
  expect(await screen.findByText(zero.name)).toBeVisible();
  expect(screen.getByText("$0,00 / $950,25")).toBeVisible();
  expect(screen.getByText("0.0% Funded")).toBeVisible();
  expect(screen.queryByText(goal.name)).not.toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(goals.mock.calls).toEqual([[expectedGet], [expectedGet], [expectedGet]]);
});

it("distinguishes a cold paused and resumed read from a confirmed empty list", async () => {
  const { queryClient, goals, mount } = setup();
  const firstRead = Promise.withResolvers<Response>();
  goals.mockReturnValueOnce(firstRead.promise);
  onlineManager.setOnline(false);
  mount();

  await waitFor(() => expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("paused"));
  expect(await screen.findByRole("status")).toHaveTextContent("Waiting for connection");
  expect(goals).not.toHaveBeenCalled();
  expectNoGoalProgress();

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(goals).toHaveBeenCalledWith(expectedGet));
  expect(queryClient.getQueryState(listKey)?.fetchStatus).toBe("fetching");
  await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Loading goals"));
  expectNoGoalProgress();

  await act(async () => firstRead.resolve(envelope([])));
  expect(await screen.findByText(emptyMessage)).toBeVisible();
  expect(goals).toHaveBeenCalledTimes(1);
});

it("formats an exact holdings valuation in the goal currency and keeps its date-only target", async () => {
  // Live holdings valuations can exceed the precision of the saved goal amount column.
  const { goals, mount } = setup([{
    ...goal, progressSource: "holdings", currentAmount: money("90071992547409.93"),
    targetAmount: money("9007199254740.97"), status: "completed",
  }]);
  mount();

  expect(await screen.findByText("$90.071.992.547.409,93 / $9.007.199.254.740,97")).toBeVisible();
  expect(screen.getByText("Target: " + new Date(2031, 3, 1, 12).toLocaleDateString())).toBeVisible();
  expect(screen.getByText("100.0% Funded")).toBeVisible();
  expect(screen.getByRole("progressbar").firstElementChild).toHaveStyle({ transform: "translateX(-0%)" });
  expect(goals.mock.calls).toEqual([[expectedGet]]);
});

it.each([
  { problem: "unproven currency", row: { ...goal, currency: null, currentAmount: "42.50", targetAmount: "950.25" },
    amountText: "— / —" },
  { problem: "invalid current amount", row: { ...goal, currentAmount: money("invalid") }, amountText: "— / $950,25" },
  { problem: "withheld progress", row: { ...goal, currentAmount: null, progressAvailability: "unavailable", status: null },
    amountText: "— / $950,25" },
])("withholds progress for $problem and keeps only the proven target", async ({ row, amountText }) => {
  const { mount } = setup([row]);
  mount();

  expect(await screen.findByText(amountText)).toBeVisible();
  expect(screen.getByText(goal.name)).toBeVisible();
  expect(screen.getByText("Progress unavailable")).toBeVisible();
  expect(screen.queryByText("on track")).not.toBeInTheDocument();
  expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
  expect(screen.queryByText(/\$0,00|K0,00|K42,50/)).not.toBeInTheDocument();
});

it("keeps the real open investment wizard and its draft through a background list failure", async () => {
  const { queryClient, goals, mount, user, fetcher } = setup();
  mount();
  expect(await screen.findByText(goal.name)).toBeVisible();
  await user.click(screen.getByRole("button", { name: "New Goal" }));
  const dialog = await screen.findByRole("dialog", { name: "Create a goal" });
  const form = within(dialog);
  expect(form.getByRole("tab", { name: "Investment" })).toHaveAttribute("aria-selected", "true");
  const name = form.getByRole("textbox", { name: "Goal name" });
  const amount = form.getByRole("spinbutton", { name: "Target amount" });
  await user.type(name, "Backyard studio");
  fireEvent.change(amount, { target: { value: "2500.25" } });

  goals.mockResolvedValueOnce(refuse(503));
  await act(async () => { await queryClient.invalidateQueries({ queryKey: listKey, exact: true }); });
  await waitFor(() => expect(screen.queryByText(goal.name)).not.toBeInTheDocument());
  expect(screen.getByRole("dialog", { name: "Create a goal" })).toBe(dialog);
  expect(name).toHaveValue("Backyard studio");
  expect(amount).toHaveValue(2500.25);

  await user.click(form.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to load investment goals");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  expect(goals.mock.calls).toEqual([[expectedGet], [expectedGet]]);
  expect(queryClient.getMutationCache().getAll()).toHaveLength(0);
  expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});
