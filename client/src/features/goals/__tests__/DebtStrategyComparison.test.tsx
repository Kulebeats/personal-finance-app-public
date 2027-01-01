import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { Goal } from "@/hooks/useGoals";
import { DebtStrategyComparison } from "../components/DebtStrategyComparison";
import { useDebtStrategies } from "../components/detail/useDebtStrategies";

type StrategyRequest = { method: string; debts: Array<{ id: string; balance: number; rate: number; minPayment: number }> };
const compare = vi.hoisted(() => vi.fn<(request: StrategyRequest) => Promise<unknown[]>>());
vi.mock("@/hooks/useGoals", () => ({ useDebtStrategy: () => ({ mutateAsync: compare, isPending: false }) }));

const debt = (id: string, currency: string, currentAmount: string): Goal => ({
  id, householdId: "household", name: `${id} debt`, type: "pay_down", goalType: "credit_card", currency,
  currentAmount, targetAmount: "5000.00", interestRate: "12.00", minimumPayment: "100.00",
  progressAvailability: "available", isArchived: false, isCompleted: false,
  createdAt: "2026-01-01", updatedAt: "2026-01-01",
} as Goal);
const card = debt("card", "ZMW", "900.00"), loan = debt("loan", "ZMW", "2500.00");
const travel = debt("travel", "USD", "300.00"), store = debt("store", "USD", "450.00");

function Comparison({ goal, goals }: { goal: Goal; goals: Goal[] }) {
  const strategies = useDebtStrategies(goal, goals, { status: "ready", retry: () => {} });
  return <DebtStrategyComparison strategies={strategies} formatCurrency={(amount) => `${goal.currency} ${amount.toFixed(2)}`} />;
}

const runButton = () => screen.getByRole("button", { name: "Run strategies" });
const comparedIds = () => compare.mock.calls.map(([request]) => [request.method, request.debts.map(({ id }) => id)]);

beforeEach(() => {
  compare.mockReset().mockImplementation(async ({ debts }) =>
    debts.map(({ id }, index) => ({ debtId: id, payoffOrder: index + 1, payoffDate: "2027-02-28" })));
});

it("compares only the open goal's currency and says what it left out", async () => {
  render(<Comparison goal={card} goals={[card, travel, loan]} />);
  expect(screen.getByText("1 pay down goal in another currency is not included.")).toBeVisible();

  await userEvent.click(runButton());
  expect(await screen.findAllByText("card debt")).toHaveLength(2);
  expect(comparedIds()).toEqual([["snowball", ["card", "loan"]], ["avalanche", ["card", "loan"]]]);
  expect(screen.getAllByText("(ZMW 2500.00)")).toHaveLength(2);
  expect(screen.queryByText("travel debt")).not.toBeInTheDocument();
});

it("needs two debts in the same currency", () => {
  render(<Comparison goal={card} goals={[card, travel, store]} />);
  expect(runButton()).toBeDisabled();
  expect(screen.getByText("2 pay down goals in other currencies are not included.")).toBeVisible();
  expect(screen.getByText(/Add at least two pay down goals in this currency/)).toBeVisible();
});

it("drops a result when the goal or its debts change, even one still on its way", async () => {
  const goals = [card, loan, travel, store];
  const { rerender } = render(<Comparison goal={card} goals={goals} />);
  await userEvent.click(runButton());
  expect(await screen.findAllByText("loan debt")).toHaveLength(2);

  rerender(<Comparison goal={travel} goals={goals} />);
  expect(screen.queryByText("loan debt")).not.toBeInTheDocument();
  expect(screen.getAllByText("Run the strategy to see the payoff order.")).toHaveLength(2);

  const reply = Promise.withResolvers<unknown[]>();
  compare.mockReturnValueOnce(Promise.resolve([])).mockReturnValueOnce(reply.promise);
  await userEvent.click(runButton());
  const paid = goals.map((goal) => goal.id === "store" ? { ...store, currentAmount: "50.00" } : goal);
  rerender(<Comparison goal={travel} goals={paid} />);
  await act(async () => reply.resolve([{ debtId: "store", payoffOrder: 1, payoffDate: "2027-02-28" }]));
  expect(screen.queryByText("store debt")).not.toBeInTheDocument();

  // The run ended with the change, so its reply does not come back with the old terms.
  rerender(<Comparison goal={travel} goals={goals} />);
  expect(screen.queryByText("store debt")).not.toBeInTheDocument();
});

it("does not send the second comparison after the debts change", async () => {
  const { rerender } = render(<Comparison goal={card} goals={[card, loan]} />);
  const reply = Promise.withResolvers<unknown[]>();
  compare.mockReturnValueOnce(reply.promise);
  await userEvent.click(runButton());
  rerender(<Comparison goal={card} goals={[card, { ...loan, interestRate: "19.00" }]} />);
  await act(async () => reply.resolve([]));
  expect(comparedIds()).toEqual([["snowball", ["card", "loan"]]]);
});

it("replaces an earlier result with a safe message when a later run fails", async () => {
  render(<Comparison goal={card} goals={[card, loan]} />);
  await userEvent.click(runButton());
  expect(await screen.findAllByText("loan debt")).toHaveLength(2);

  compare.mockRejectedValueOnce(new Error("Synthetic private error detail"));
  await userEvent.click(runButton());
  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to compare these strategies. Please run them again.");
  expect(screen.queryByText("loan debt")).not.toBeInTheDocument();

  await userEvent.click(runButton());
  expect(await screen.findAllByText("loan debt")).toHaveLength(2);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});
