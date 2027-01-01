import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { afterEach, expect, it, vi } from "vitest";
import { SessionBoundary } from "@/components/session/SessionBoundary";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionProvider } from "@/contexts/SessionContext";
import type { GoalWire } from "@/features/goals/goalMoney";
import type { GoalWithProgress, PayoffScenario } from "@/hooks/useGoals";
import { clearCsrfToken } from "@/lib/api";
import { retireOperationLifetime } from "@/lib/operation-lifetime";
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
const date = "2026-10-01";
const money = (amount: string) => ({ amount, currency: "ZMW" });
const debt: GoalWire<GoalWithProgress> = {
  id: ids.goal, householdId: ids.household, name: "Card payoff", type: "pay_down", goalType: "credit_card",
  currency: "ZMW", currentAmount: money("1000"), targetAmount: money("0"), percentComplete: 0, remaining: 1000,
  debtAccountId: ids.account, interestRate: "12", minimumPayment: money("100"), monthlyPayment: money("250"),
  payoffMethod: "custom", progressAvailability: "available", isArchived: false, isCompleted: false, status: "on_track",
  startDate: date, createdAt: date, updatedAt: date,
};
const account = {
  id: ids.account, householdId: ids.household, name: "Synthetic card", type: "credit", balance: "-1000",
  initialBalance: "-1000", currency: "ZMW", isAsset: false, isPrivate: false, isHidden: false, isArchived: false,
  displayOrder: 0, createdAt: date, updatedAt: date,
};
const plan = (totalInterest: number): PayoffScenario => ({
  monthlyPayment: 250, payoffDate: "2027-05-31", totalInterest, totalPayment: 1000 + totalInterest,
  monthsToPayoff: 5, interestSavedVsMinimum: 0, schedule: [],
});

const ok = (data: unknown) => Response.json({ success: true, data });
const failed = (status: number) => Response.json({
  success: false,
  error: { code: status === 403 ? "FORBIDDEN" : "INTERNAL_ERROR", message: "Synthetic private error detail" },
}, { status });
function deferred() {
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  return { released, release };
}

/** `scenarios` and `calculation` stand in for the nth answer (from 1); undefined keeps the ordinary one. */
function mount({ scenarios, calculation: answer }: {
  scenarios?: (nth: number) => Promise<Response> | Response | undefined;
  calculation?: (nth: number) => Promise<Response> | Response | undefined;
} = {}) {
  let goal = debt;
  const requests: string[] = [];
  const nth = (path: string) => requests.filter((request) => request.endsWith(path)).length;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname: path } = new URL(String(input), "http://localhost");
    const method = init?.method ?? "GET";
    requests.push(`${method} ${path}`);
    const interest = goal.interestRate === "12" ? 26.5 : 53.75;
    if (path === "/api/auth/session") return ok({
      state: "ready", subject: { id: ids.subject, email: "synthetic@example.invalid", displayName: "Synthetic" },
      household: { id: ids.household, role: "member" },
    });
    if (path === "/api/csrf-token") return Response.json({ csrfToken: "synthetic-token" });
    if (path === "/api/settings/display") return ok({ settings: {
      userId: ids.subject, currency: "ZMW", theme: "light", timezone: "Africa/Lusaka", numberFormat: "US",
      dateFormat: "MM/DD/YYYY", firstDayOfWeek: "Sunday", viewMode: "comfortable",
    } });
    if (path === "/api/household/general") return ok({ household: {
      id: ids.household, name: "Synthetic household", currency: "ZMW", timeZone: "Africa/Lusaka",
    } });
    if (path === "/api/accounts") return ok([account]);
    if (path === "/api/goals") return ok([goal]);
    if (path === `/api/goals/${ids.goal}` && method === "PUT") {
      goal = { ...goal, interestRate: JSON.parse(String(init?.body)).interestRate };
      return ok(goal);
    }
    if (path === `/api/goals/${ids.goal}`) return ok(goal);
    if (path.endsWith("/payoff-scenarios")) {
      return await scenarios?.(nth("/payoff-scenarios")) ?? ok({ minimum: plan(interest), current: plan(interest), accelerated: plan(interest), aggressive: plan(interest) });
    }
    if (path.endsWith("/calculate-payoff")) return await answer?.(nth("/calculate-payoff")) ?? ok(plan(interest / 2));
    if (path === "/api/goals/summary") return ok({
      saveUp: { total: 0, onTrack: 0, behind: 0, atRisk: 0, completed: 0, totalSaved: money("0"), totalTarget: money("0"), overallProgress: 0 },
      payDown: { total: 1, totalDebt: money("1000"), totalPaid: money("0"), projectedInterest: money("0"), onTrack: 1, behind: 0 },
      recentActivity: [], upcomingMilestones: [],
    });
    if (path === "/api/transactions") return Response.json({ success: true, data: [], pagination: {
      limit: 50, offset: 0, count: 0, totalCount: 0, total: 0, page: 1, pageSize: 50, hasNext: false, hasPrev: false,
    } });
    return ok([]);
  }));
  const location = memoryLocation({ path: "/goals/" + ids.goal });
  render(
    <Router hook={location.hook} searchHook={location.searchHook}>
      <TooltipProvider><SessionProvider><SessionBoundary>
        <Route path="/goals/:id" component={Goals} />
      </SessionBoundary></SessionProvider></TooltipProvider>
    </Router>,
  );
  return { count: (request: string) => requests.filter((sent) => sent === request).length };
}

const scenariosRead = `GET /api/goals/${ids.goal}/payoff-scenarios`;
const calculation = `POST /api/goals/${ids.goal}/calculate-payoff`;
const details = () => screen.findByRole("dialog", { name: "Goal details" });
const totalInterest = (dialog: HTMLElement) => within(dialog).getByText("Total interest").nextElementSibling;
const scenario = (dialog: HTMLElement) => within(dialog).getByRole("combobox", { name: "Payoff scenario" });

async function changeRate(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement) {
  await user.click(within(dialog).getByRole("button", { name: /^Edit/ }));
  const rate = await screen.findByLabelText("Interest rate (%)");
  await user.clear(rate);
  await user.type(rate, "24");
  await user.click(screen.getByRole("button", { name: "Save changes" }));
}

async function calculate(user: ReturnType<typeof userEvent.setup>, dialog: HTMLElement, payment: string) {
  await user.type(await within(dialog).findByLabelText("Monthly payment"), payment);
  await user.click(within(dialog).getByRole("button", { name: "Calculate" }));
}

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  clearCsrfToken();
  vi.unstubAllGlobals();
});

it("replaces the payoff figures and withdraws the custom plan once the debt's terms change", async () => {
  const user = userEvent.setup();
  const server = mount();
  const dialog = await details();
  await waitFor(() => expect(totalInterest(dialog)).toHaveTextContent("K26.50"));
  await calculate(user, dialog, "500");
  await waitFor(() => expect(totalInterest(dialog)).toHaveTextContent("K13.25"));
  expect(within(dialog).getByText(/Interest: K13\.25/)).toBeVisible();

  await changeRate(user, dialog);

  await waitFor(() => expect(totalInterest(dialog)).toHaveTextContent("K53.75"));
  expect(server.count(scenariosRead)).toBe(2);
  expect(within(dialog).queryByText(/K13\.25/)).not.toBeInTheDocument();
  expect(scenario(dialog)).toHaveTextContent("Current");
}, 15_000);

it("offers a retry when the payoff scenarios cannot be read", async () => {
  const user = userEvent.setup();
  const server = mount({ scenarios: (nth) => nth === 1 ? failed(500) : undefined });
  const dialog = await details();
  expect(await within(dialog).findByText("Unable to verify payoff scenarios.")).toBeVisible();
  expect(within(dialog).queryByText("No payoff data.")).not.toBeInTheDocument();

  await user.click(within(dialog).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(totalInterest(dialog)).toHaveTextContent("K26.50"));
  expect(server.count(scenariosRead)).toBe(2);
}, 15_000);

it("says which custom payment is missing, and sends nothing until it is given", async () => {
  const user = userEvent.setup();
  const server = mount();
  const dialog = await details();
  const payment = await within(dialog).findByLabelText("Monthly payment");
  const calculate = within(dialog).getByRole("button", { name: "Calculate" });

  await user.click(calculate);
  expect(within(dialog).getByRole("alert")).toHaveTextContent("Enter a monthly payment above zero.");
  expect(payment).toHaveAttribute("aria-invalid", "true");
  await user.type(payment, "500");
  await user.type(within(dialog).getByLabelText("One-time payment"), "-1");
  await user.click(calculate);
  expect(within(dialog).getByRole("alert")).toHaveTextContent("A one-time payment cannot be below zero.");
  expect(server.count(calculation)).toBe(0);

  await user.clear(within(dialog).getByLabelText("One-time payment"));
  await user.click(calculate);
  await waitFor(() => expect(server.count(calculation)).toBe(1));
  expect(within(dialog).queryByRole("alert")).not.toBeInTheDocument();
}, 15_000);

it("never shows the old figures for new terms while the new ones are slow, or after they fail", async () => {
  const user = userEvent.setup();
  const second = deferred();
  mount({ scenarios: (nth) => nth === 2 ? second.released.then(() => failed(500)) : undefined });
  const dialog = await details();
  await waitFor(() => expect(totalInterest(dialog)).toHaveTextContent("K26.50"));
  await changeRate(user, dialog);

  expect(await within(dialog).findByText("Checking payoff scenarios…")).toBeVisible();
  expect(within(dialog).queryByText("Total interest")).not.toBeInTheDocument();
  second.release();
  expect(await within(dialog).findByText("Unable to verify payoff scenarios.")).toBeVisible();
  expect(within(dialog).queryByText("Total interest")).not.toBeInTheDocument();
  await user.click(within(dialog).getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(totalInterest(dialog)).toHaveTextContent("K53.75"));
}, 15_000);

it("withdraws a custom plan when the payments change, and ignores a reply for the earlier ones", async () => {
  const user = userEvent.setup();
  const second = deferred();
  const server = mount({ calculation: (nth) => nth === 2 ? second.released.then(() => ok(plan(77.25))) : undefined });
  const dialog = await details();
  await calculate(user, dialog, "500");
  await waitFor(() => expect(scenario(dialog)).toHaveTextContent("Custom"));

  await calculate(user, dialog, "1"); // 5001
  await waitFor(() => expect(server.count(calculation)).toBe(2));
  expect(scenario(dialog)).toHaveTextContent("Current");
  expect(within(dialog).queryByText(/K13\.25/)).not.toBeInTheDocument();
  await user.type(within(dialog).getByLabelText("Monthly payment"), "2"); // 50012
  second.release();
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Calculate" })).toBeEnabled());
  expect(totalInterest(dialog)).toHaveTextContent("K26.50");
  expect(within(dialog).queryByText(/K77\.25/)).not.toBeInTheDocument();
}, 15_000);

it.each([
  { reason: "withheld", answer: () => ok(null), shown: "Progress unavailable" },
  { reason: "refused", answer: () => failed(403), shown: "Unable to verify payoff scenarios." },
])("shows no plan and no calculator when the scenarios are $reason", async ({ answer, shown }) => {
  mount({ scenarios: answer });
  const dialog = await details();
  expect(await within(dialog).findByText(shown)).toBeVisible();
  for (const text of ["Total interest", "Custom payoff", "No payoff data."]) {
    expect(within(dialog).queryByText(text)).not.toBeInTheDocument();
  }
}, 15_000);

it.each([
  { payments: "the same payments", edit: "" },
  { payments: "payments that have since changed", edit: "1" },
])("keeps the scenario chosen while a calculation was running, for $payments", async ({ edit }) => {
  const user = userEvent.setup();
  const reply = deferred();
  const server = mount({
    scenarios: () => ok({ minimum: plan(99.75), current: plan(26.5), accelerated: plan(26.5), aggressive: plan(26.5) }),
    calculation: () => reply.released.then(() => ok(plan(13.25))),
  });
  const dialog = await details();
  await calculate(user, dialog, "500");
  await waitFor(() => expect(server.count(calculation)).toBe(1));
  if (edit) await user.type(within(dialog).getByLabelText("Monthly payment"), edit);
  await user.click(scenario(dialog));
  await user.click(await screen.findByRole("option", { name: "Minimum" }));
  reply.release();
  await waitFor(() => expect(within(dialog).getByRole("button", { name: "Calculate" })).toBeEnabled());
  expect(scenario(dialog)).toHaveTextContent("Minimum");
  expect(totalInterest(dialog)).toHaveTextContent("K99.75");
}, 15_000);

it.each([
  { when: "for payments that have since changed", closeFirst: false },
  { when: "after the goal was closed", closeFirst: true },
])("hides every plan once a calculation is withheld $when, until access is confirmed again", async ({ closeFirst }) => {
  const user = userEvent.setup();
  const reply = deferred();
  const recheck = deferred();
  const server = mount({
    scenarios: (nth) => nth > 1 ? recheck.released.then(() => undefined as unknown as Response) : undefined,
    calculation: () => reply.released.then(() => ok(null)),
  });
  const reopen = async () => {
    await user.click(within(await details()).getAllByRole("button", { name: "Close" })[0]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    if (closeFirst) reply.release();
    await user.click(screen.getByRole("tab", { name: "Pay Down" }));
    await user.click(await screen.findByRole("heading", { name: "Card payoff", level: 3 }));
  };
  const expectWithheld = async () => {
    const dialog = await details();
    expect(await within(dialog).findByText("Progress unavailable")).toBeVisible();
    for (const text of ["Total interest", "Custom payoff"]) expect(within(dialog).queryByText(text)).not.toBeInTheDocument();
    expect(within(dialog).queryByRole("combobox", { name: "Payoff scenario" })).not.toBeInTheDocument();
  };
  const dialog = await details();
  await calculate(user, dialog, "500");
  await waitFor(() => expect(server.count(calculation)).toBe(1));
  if (!closeFirst) {
    await user.type(within(dialog).getByLabelText("Monthly payment"), "1");
    reply.release();
    await expectWithheld();
  }
  await reopen();
  await expectWithheld();
  recheck.release();
  await waitFor(async () => expect(totalInterest(await details())).toHaveTextContent("K26.50"));
}, 20_000);

it("offers a retry, and still no figures, when the recheck after a withheld calculation fails", async () => {
  const user = userEvent.setup();
  const recovery = deferred();
  mount({
    scenarios: (nth) => nth === 2 ? failed(500) : nth === 3 ? recovery.released.then(() => undefined as unknown as Response) : undefined,
    calculation: () => ok(null),
  });
  const expectNoPlan = () => {
    for (const text of ["Total interest", "Custom payoff"]) expect(screen.queryByText(text)).not.toBeInTheDocument();
  };
  await calculate(user, await details(), "500");
  expect(await screen.findByText("Unable to verify payoff scenarios.")).toBeVisible();
  expectNoPlan();
  await user.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByText("Checking payoff scenarios…")).toBeVisible();
  expectNoPlan();
  recovery.release();
  await waitFor(async () => expect(totalInterest(await details())).toHaveTextContent("K26.50"));
}, 15_000);
