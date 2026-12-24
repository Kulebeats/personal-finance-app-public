// NEW-16: the detail dialog's rollover switch, through the real save hooks to
// the request. Only the API transport and the toast are replaced.
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, it, vi } from "vitest";
import type { Category, CategoryGroup } from "@/hooks/use-settings";
import { budgetKeys, type BudgetWithProgress } from "@/hooks/useBudgets";
import type { UnavailableBudget } from "@/hooks/useUnavailableBudgets";
import { BudgetDetailModal } from "../components/BudgetDetailModal";
import { UnavailableBudgetsNotice } from "../components/UnavailableBudgetsNotice";
import { buildBudgetGroupsFromApi } from "../hooks/budgetGroupUtils";
import { useBudgetRolloverSave } from "../hooks/useBudgetRolloverSave";

const mocks = vi.hoisted(() => ({ apiCall: vi.fn(), toast: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiCall: mocks.apiCall }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ formatCurrency: (value: number) => `K${value}` }),
}));
vi.mock("../hooks/useBudgetCategoryHistory", () => ({
  useBudgetCategoryHistory: () => ({ points: [], isLoading: false, isError: false, hasData: false, average: null }),
}));

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const budget: BudgetWithProgress = {
  id: "b1", householdId: "household", name: "Groceries", categoryId: "groceries",
  amount: zmw("500.00"), spent: zmw("350.00"), remaining: zmw("150.00"), percentUsed: 70,
  period: "monthly", rolloverEnabled: false, isActive: true, createdAt: "", updatedAt: "",
};
const category: Category = {
  id: "groceries", householdId: "household", groupId: "food", name: "Groceries", icon: null, color: null,
  displayOrder: 0, includeInBudget: true, isArchived: false, createdAt: "", updatedAt: "",
};
const group: CategoryGroup = {
  id: "food", householdId: "household", name: "Food", type: "expenses", budgetMode: "by_category",
  isArchived: false, displayOrder: 0, rolloverEnabled: false, createdAt: "", updatedAt: "",
};

const historyMessage = "An earlier month has no saved limit. Turn off rollover for this budget to show it again.";
const withheld = (code: string, message: string, rolloverEnabled?: boolean): UnavailableBudget => ({
  id: "b1", name: "Groceries", categoryId: "groceries", categoryGroupId: null, currency: "ZMW", reason: { code, message }, rolloverEnabled,
});

interface DialogProps { budgets: BudgetWithProgress[]; unavailable?: UnavailableBudget[]; isHouseholdRolloverOn?: boolean }
function Dialog({ budgets, unavailable = [], isHouseholdRolloverOn = true }: DialogProps) {
  const saveRollover = useBudgetRolloverSave();
  const groups = buildBudgetGroupsFromApi(budgets, [category], [group], unavailable);
  return <BudgetDetailModal selected={{ groupId: "food", itemId: "groceries", groupName: "Food", item: groups[0].items[0] }}
    groups={groups} year={2026} month={7} onClose={vi.fn()} onUpdate={vi.fn()}
    onSaveRollover={saveRollover} isHouseholdRolloverOn={isHouseholdRolloverOn} />;
}

function mount(budgets: BudgetWithProgress[], isHouseholdRolloverOn?: boolean, unavailable?: UnavailableBudget[]) {
  const client = new QueryClient();
  const invalidate = vi.spyOn(client, "invalidateQueries");
  const tree = (rows: BudgetWithProgress[]) => <QueryClientProvider client={client}>
    <Dialog budgets={rows} unavailable={unavailable} isHouseholdRolloverOn={isHouseholdRolloverOn} />
  </QueryClientProvider>;
  const view = render(tree(budgets));
  return { invalidate, refresh: (rows: BudgetWithProgress[]) => view.rerender(tree(rows)) };
}
const rollover = () => screen.getByRole("switch", { name: "Rollover unused budget" });

beforeEach(() => { vi.resetAllMocks(); });

it.each([true, false])("shows the budget's stored flag (%s)", rolloverEnabled => {
  mount([{ ...budget, rolloverEnabled }]);
  expect(rollover()).toBeEnabled();
  expect(rollover()).toHaveAttribute("aria-checked", String(rolloverEnabled));
  expect(screen.queryByText(/Rollover is off for your household/)).not.toBeInTheDocument();
});

it("sends one change with only the flag, waits for it, then refreshes the budget figures", async () => {
  const user = userEvent.setup();
  const saved = Promise.withResolvers<{ success: boolean; data: BudgetWithProgress }>();
  mocks.apiCall.mockReturnValue(saved.promise);
  const { invalidate, refresh } = mount([budget]);

  await user.click(rollover());
  expect(rollover()).toBeChecked();
  expect(rollover()).toBeDisabled();
  await user.click(rollover());
  expect(mocks.apiCall.mock.calls).toEqual([
    ["/budgets/b1", { method: "PUT", body: JSON.stringify({ rolloverEnabled: true }) }],
  ]);
  expect(invalidate).not.toHaveBeenCalled();

  saved.resolve({ success: true, data: { ...budget, rolloverEnabled: true } });
  await waitFor(() => expect(rollover()).toBeEnabled());
  // Still on before the refreshed budget arrives, and afterwards.
  expect(rollover()).toBeChecked();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: budgetKeys.all });
  refresh([{ ...budget, rolloverEnabled: true }]);
  expect(rollover()).toBeChecked();
  expect(mocks.apiCall).toHaveBeenCalledTimes(1);
});

it("returns to the stored value and reports the failure when the save fails", async () => {
  const user = userEvent.setup();
  mocks.apiCall.mockRejectedValue(new Error("offline"));
  mount([{ ...budget, rolloverEnabled: true }]);

  await user.click(rollover());
  await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(rollover()).toBeEnabled());
  expect(rollover()).toBeChecked();
  expect(mocks.apiCall).toHaveBeenCalledTimes(1);
  expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Failed to update budget", variant: "destructive" }));
});

it("says the household setting must be on too when it is off", () => {
  mount([budget], false);
  expect(rollover()).toBeEnabled();
  expect(rollover()).toHaveAccessibleDescription(/Rollover is off for your household.*Household Settings/);
});

it("cannot be switched for a category without a budget", () => {
  mount([]);
  expect(rollover()).toBeDisabled();
  expect(rollover()).not.toBeChecked();
  expect(rollover()).toHaveAccessibleDescription(/Set a budget for this category first/);
});

it("can be turned off for a budget its rollover keeps off the page, and both the dialog and the notice say why", async () => {
  const user = userEvent.setup();
  mocks.apiCall.mockResolvedValue({ success: true, data: budget });
  const row = withheld("BUDGET_ROLLOVER_HISTORY_UNAVAILABLE", historyMessage, true);
  mount([], true, [row]);
  expect(rollover()).toBeChecked();
  expect(rollover()).toHaveAccessibleDescription(new RegExp(historyMessage));

  await user.click(rollover());
  await waitFor(() => expect(rollover()).toBeEnabled());
  expect(rollover()).not.toBeChecked();
  expect(mocks.apiCall.mock.calls).toEqual([
    ["/budgets/b1", { method: "PUT", body: JSON.stringify({ rolloverEnabled: false }) }],
  ]);

  cleanup();
  render(<UnavailableBudgetsNotice budgets={[row]} />);
  expect(screen.getByRole("status", { name: "Budgets not shown this month" })).toHaveTextContent(`Groceries: ${historyMessage}`);
});

it("stays disabled for a budget set aside because of its currency", () => {
  mount([], true, [withheld("BUDGET_CURRENCY_MISMATCH", "This budget's limit is in USD.")]);
  expect(rollover()).toBeDisabled();
  expect(rollover()).not.toBeChecked();
});
