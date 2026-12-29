import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import type { PayoffScenario } from "@/hooks/useGoals";
import { DebtStrategyPanel } from "../components/DebtStrategyPanel";
import { GoalProgressChart } from "../components/GoalProgressChart";

const formatCurrency = (amount: number) => `K${amount.toFixed(2)}`;
const PAYOFF_DAY = new Date(2027, 1, 28).toLocaleDateString();

const scenario: PayoffScenario = {
  monthlyPayment: 100, payoffDate: "2027-02-28", totalInterest: 12.5, totalPayment: 162.5,
  monthsToPayoff: 2, interestSavedVsMinimum: 3.25, schedule: [],
};

const valueOf = (label: string) => screen.getByText(label).nextElementSibling;

it("shows the payoff day the server sent, west of UTC (NEW-15)", () => {
  expect(new Date("2027-02-28").getDate()).toBe(27); // this file runs in New York
  render(<>
    <GoalProgressChart scenarioData={scenario} scenarioKey="current" formatCurrency={formatCurrency} />
    <DebtStrategyPanel title="Snowball" formatCurrency={formatCurrency}
      rows={[{ id: "debt", order: 1, name: "Card", balance: 150, payoffDate: "2027-02-28" }]} />
  </>);

  expect(screen.getAllByText(PAYOFF_DAY)).toHaveLength(2);
  expect(valueOf("Total payment")).toHaveTextContent("K162.50");
  expect(valueOf("Interest saved vs minimum")).toHaveTextContent("K3.25");
});

it("shows no totals for a plan that never clears the debt", () => {
  render(<GoalProgressChart scenarioKey="minimum" formatCurrency={formatCurrency}
    scenarioData={{ ...scenario, payoffDate: null, monthsToPayoff: null, interestSavedVsMinimum: null }} />);

  for (const label of ["Payoff date", "Total payment", "Total interest", "Interest saved vs minimum"]) {
    expect(valueOf(label)).toHaveTextContent("N/A");
  }
  expect(screen.getByText("Payment is too low to pay off this debt.")).toBeVisible();
});
