import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { goalKeys } from "@/hooks/useGoals";
import { clearCsrfToken } from "@/lib/api";
import { DebtStrategyComparison } from "../components/DebtStrategyComparison";
import { useDebtStrategies } from "../components/detail/useDebtStrategies";
import { useGoalDetailData } from "../components/detail/useGoalDetailData";

const debt = (id: string, currentAmount: string) => ({
  id, householdId: "household", name: `${id} debt`, type: "pay_down", goalType: "credit_card", currency: "ZMW",
  currentAmount: { amount: currentAmount, currency: "ZMW" }, targetAmount: { amount: "5000.00", currency: "ZMW" },
  interestRate: "12.00", minimumPayment: { amount: "100.00", currency: "ZMW" },
  progressAvailability: "available", isArchived: false, isCompleted: false,
  startDate: "2026-01-01", createdAt: "2026-01-01", updatedAt: "2026-01-01",
});
const debts = [debt("card", "900.00"), debt("loan", "2500.00")];
const ok = (data: unknown) => Response.json({ success: true, data });
const refused = (status: number) => Response.json(
  { success: false, error: { code: "SYNTHETIC", message: "Synthetic private error detail" } }, { status });

function OpenGoal() {
  const data = useGoalDetailData({ goalId: "card", open: true });
  const strategies = useDebtStrategies(data.goal, data.payDownGoals, data.payDownGoalsRead);
  return (
    <>
      <h1>{data.goal?.name}</h1>
      <DebtStrategyComparison strategies={strategies} formatCurrency={(amount) => `ZMW ${amount.toFixed(2)}`} />
    </>
  );
}

afterEach(() => {
  clearCsrfToken();
  vi.unstubAllGlobals();
});

it.each([503, 403])("withdraws the comparison when the debt list is refused with %s, through a retry", async (status) => {
  let listReply = async () => ok(debts);
  const posts: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const { pathname } = new URL(String(input), "http://localhost");
    if (pathname === "/api/csrf-token") return Response.json({ csrfToken: "synthetic" });
    if (init?.method === "POST") {
      posts.push(pathname);
      return ok(debts.map(({ id }, index) => ({ debtId: id, payoffOrder: index + 1, payoffDate: "2027-02-28" })));
    }
    if (pathname === "/api/goals") return listReply();
    if (pathname === "/api/goals/card") return ok(debts[0]);
    if (pathname === "/api/goals/card/payoff-scenarios") return ok(null);
    return ok([]);
  }));
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><OpenGoal /></QueryClientProvider>);
  const runButton = screen.getByRole("button", { name: "Run strategies" });
  await waitFor(() => expect(runButton).toBeEnabled());
  await userEvent.click(runButton);
  expect(await screen.findAllByText("loan debt")).toHaveLength(2);
  expect(posts).toHaveLength(2);

  const expectWithdrawn = () => {
    expect(screen.queryByText("loan debt")).not.toBeInTheDocument();
    expect(screen.queryByText(/Add at least two/)).not.toBeInTheDocument();
    expect(runButton).toBeDisabled();
    expect(screen.getByRole("heading", { name: "card debt" })).toBeVisible();
  };
  listReply = async () => refused(status);
  await act(() => client.refetchQueries({ queryKey: goalKeys.listRoot() }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Unable to verify your pay down goals.");
  expect(screen.queryByText(/Synthetic private/)).not.toBeInTheDocument();
  expectWithdrawn();

  const reply = Promise.withResolvers<Response>();
  listReply = () => reply.promise;
  await userEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(await screen.findByRole("status")).toHaveTextContent("Checking your pay down goals…");
  expectWithdrawn();

  await act(async () => reply.resolve(ok([debts[0], debt("loan", "2400.00")])));
  await waitFor(() => expect(runButton).toBeEnabled());
  expect(screen.queryByText("loan debt")).not.toBeInTheDocument();
  expect(posts).toHaveLength(2);
});
