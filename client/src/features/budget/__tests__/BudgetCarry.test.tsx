/**
 * J08: money carried over from earlier months counts the same in a category
 * row, its group, the section and the summary, and each one says so.
 */
import { render, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import BudgetStatusWidget from "@/components/dashboard/BudgetStatusWidget";
import type { Category, CategoryGroup } from "@/hooks/use-settings";
import type { BudgetWithProgress } from "@/hooks/useBudgets";
import { BudgetSection } from "../components/BudgetSection";
import { BudgetSummaryCard } from "../components/BudgetSummaryCard";
import { buildBudgetGroupsFromApi, buildFlexDisplayGroups, calculateBudgetTotals } from "../hooks/budgetGroupUtils";
import type { BudgetGroup } from "../types";

const { currentMonth } = vi.hoisted(() => ({ currentMonth: vi.fn() }));
vi.mock("@/hooks/useBudgets", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/useBudgets")>(), useCurrentMonthBudgets: currentMonth,
}));
vi.mock("@/contexts/SettingsContext", () => {
  const format = new Intl.NumberFormat("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return { useFormatters: () => ({ formatCurrency: (value: number) => `K${format.format(value)}` }) };
});

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const budget = (partial: Partial<BudgetWithProgress>): BudgetWithProgress => ({
  id: "b1", householdId: "household", name: "Groceries", categoryId: "groceries", amount: zmw("1000.00"),
  spent: zmw("100.00"), remaining: zmw("1350.00"), rolloverIn: zmw("450.00"), percentUsed: 6.9, period: "monthly",
  rolloverEnabled: true, isActive: true, createdAt: "", updatedAt: "", ...partial,
});
const category: Category = {
  id: "groceries", householdId: "household", groupId: "food", name: "Groceries", icon: null, color: null,
  displayOrder: 0, includeInBudget: true, isArchived: false, createdAt: "", updatedAt: "",
};
const group = (budgetMode: CategoryGroup["budgetMode"]): CategoryGroup => ({
  id: "food", householdId: "household", name: "Food", type: "expenses", budgetMode,
  isArchived: false, displayOrder: 0, rolloverEnabled: false, createdAt: "", updatedAt: "",
});

function show(groups: BudgetGroup[]) {
  render(<>
    <BudgetSection title="Expenses" groups={groups} onToggleGroup={vi.fn()} onAddItemToGroup={vi.fn()} onUpdateItem={vi.fn()}
      showUnbudgeted={false} onToggleShowUnbudgeted={vi.fn()} />
    <BudgetSummaryCard {...calculateBudgetTotals(groups)} incomeGroups={[]} expenseGroups={groups} summaryTab="summary" onTabChange={vi.fn()} />
  </>);
}

describe("budget money carried over", () => {
  it("adds a category's carry to its row, group, section and summary", () => {
    show(buildBudgetGroupsFromApi([budget({})], [category], [group("by_category")]));

    const row = screen.getByRole("button", {
      name: "Groceries budget category, K1,000.00 budgeted, K100.00 spent, includes K450.00 carried over, K1,350.00 remaining" });
    expect(within(row).getByText("Includes K450.00 carried over")).toBeVisible();
    expect(screen.getAllByText("K1,350.00")).toHaveLength(3);
    expect(screen.getByText("K1,350.00 remaining")).toBeVisible();
    expect(screen.getByRole("progressbar", { name: "Expenses progress: 7%" })).toBeVisible();
  });

  it("takes an overspent earlier month off what remains", () => {
    show(buildBudgetGroupsFromApi([budget({ remaining: zmw("700.00"), rolloverIn: zmw("-200.00") })], [category], [group("by_category")]));

    expect(screen.getByRole("button", {
      name: "Groceries budget category, K1,000.00 budgeted, K100.00 spent, less K200.00 overspent earlier, K700.00 remaining",
    })).toBeVisible();
    expect(screen.getAllByText("K700.00")).toHaveLength(3);
    expect(screen.getAllByText("Less K200.00 overspent earlier")).toHaveLength(3);
  });

  it("counts a group budget's carry once in both display modes", () => {
    const rows = buildBudgetGroupsFromApi([budget({ categoryId: null, categoryGroupId: "food" })], [category], [group("by_group")]);

    expect(calculateBudgetTotals(rows)).toMatchObject({ totalExpenseBudget: 1000, expenseRemaining: 1350 });
    expect(calculateBudgetTotals(buildFlexDisplayGroups({ groups: rows }))).toMatchObject({ totalExpenseBudget: 1000, expenseRemaining: 1350 });
  });

  it("counts only the flexible budget's own carry when it covers the categories", () => {
    const rows = buildBudgetGroupsFromApi([budget({})], [category], [group("by_category")]);
    const flex = buildFlexDisplayGroups({ groups: rows, flexBudgetId: "flex", flexBudgetAmount: 800, flexBudgetCarried: 50 });

    expect(calculateBudgetTotals(flex)).toMatchObject({ totalExpenseBudget: 800, expenseRemaining: 750 });
  });

  it("adds a Fixed group's carry to the flexible budget's own", () => {
    const rows = buildBudgetGroupsFromApi([budget({ categoryId: null, categoryGroupId: "food", amount: zmw("200.00"), spent: zmw("0.00"),
      remaining: zmw("300.00"), rolloverIn: zmw("100.00") })], [category], [group("by_group")]);
    const flex = buildFlexDisplayGroups({ groups: rows, flexBudgetId: "flex", flexBudgetAmount: 500, flexBudgetCarried: 500 });

    expect(calculateBudgetTotals(flex)).toMatchObject({ totalExpenseBudget: 700, expenseRemaining: 1300 });
  });

  it("says nothing about a carry when there is none", () => {
    show(buildBudgetGroupsFromApi([budget({ remaining: zmw("900.00"), rolloverIn: zmw("0.00") })], [category], [group("by_category")]));

    expect(screen.getByRole("button", {
      name: "Groceries budget category, K1,000.00 budgeted, K100.00 spent, K900.00 remaining",
    })).toBeVisible();
    expect(screen.queryByText(/carried over|overspent earlier/)).not.toBeInTheDocument();
  });

  it("counts the carry on the dashboard and calls a budget over only when it is", () => {
    currentMonth.mockReturnValue({ data: [budget({ spent: zmw("1100.00"), remaining: zmw("350.00") })], isLoading: false });
    const { rerender } = render(<BudgetStatusWidget />);
    expect(screen.getByText("K1,450.00")).toBeVisible();
    expect(screen.getByText("Includes K450.00 carried over")).toBeVisible();
    expect(screen.getByText("You are approaching your limit.")).toBeVisible();

    currentMonth.mockReturnValue({ data: [budget({ spent: zmw("1400.00"), remaining: zmw("50.00") })], isLoading: false });
    rerender(<BudgetStatusWidget />);
    expect(screen.getByText("You have almost used your budget.")).toBeVisible();

    currentMonth.mockReturnValue({ data: [budget({ spent: zmw("1500.00"), remaining: zmw("-50.00") })], isLoading: false });
    rerender(<BudgetStatusWidget />);
    expect(screen.getByText("You are over budget.")).toBeVisible();
  });
});
