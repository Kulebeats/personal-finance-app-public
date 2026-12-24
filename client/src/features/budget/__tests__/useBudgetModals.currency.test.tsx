/**
 * C3-10: the inline budget edit must write in the budget's own currency on
 * update and the household's currency on create, never the viewer's display
 * currency (which falls back to a default while settings load).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { act, renderHook } from "@testing-library/react";
import { useBudgetModals } from "../hooks/useBudgetModals";
import type { BudgetCategory, BudgetGroup } from "../types";

vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ currency: "USD", formatCurrency: (value: number) => `$${value}` }),
}));

type Options = Parameters<typeof useBudgetModals>[0];
type Mutation = { mutate: ReturnType<typeof vi.fn>; isPending: boolean };
const mutation = (): Mutation => ({ mutate: vi.fn(), isPending: false });

function setup(extra: { householdCurrency?: string; unavailableBudgets?: Options["unavailableBudgets"] }, selectedBudgetId?: string) {
  const createBudget = mutation(), updateBudget = mutation(), updateBudgetForecast = mutation(), moveBudgetAmount = mutation();
  // A variable (not a literal) so this file type-checks before and after the fix.
  const options = {
    selectedYear: 2026, selectedMonth: 2, moveMoneyOptions: [], householdId: "household",
    budgets: [{ id: "budget-zmw", currency: "ZMW" }, { id: "budget-usd", currency: "USD" }].map(budget =>
      budget.id === selectedBudgetId ? { ...budget, categoryId: "cat-1" } : budget),
    createBudget: createBudget as unknown as Options["createBudget"],
    updateBudget: updateBudget as unknown as Options["updateBudget"],
    updateBudgetForecast: updateBudgetForecast as unknown as Options["updateBudgetForecast"],
    moveBudgetAmount: moveBudgetAmount as unknown as Options["moveBudgetAmount"],
    ...extra,
  };
  const { result } = renderHook(() => useBudgetModals(options));
  function save(edit: ReturnType<typeof payload>) {
    const item: BudgetCategory = {
      id: edit.categoryId, budgetId: edit.budgetId, name: edit.categoryName, icon: () => null,
      budget: null, actual: null, remaining: null,
    };
    const group: BudgetGroup = { id: "group", name: "Food", type: "expense", items: [item] };
    act(() => { void result.current.handleCommitItemBudget(item, group, Number(edit.amount)); });
    act(() => result.current.handleBudgetEditSave(edit));
  }
  return { save, createBudget, updateBudget, updateBudgetForecast };
}
const payload = (budgetId: string | undefined, applyScope: "all_future" | "this_month") => ({
  budgetId, categoryId: "cat-1", categoryName: "Groceries", year: 2026, month: 2, amount: "250.00", applyScope,
});

describe("useBudgetModals inline edit currency", () => {
  let operation: OperationLifetime;
  beforeEach(() => {
    vi.clearAllMocks();
    operation = createOperationLifetime({ subject: "member", household: "household" });
    activateOperationLifetime(operation);
  });
  afterEach(() => retireOperationLifetime(operation));

  it("updates an existing budget in the budget's own currency when the display currency differs", () => {
    const { save, updateBudget, updateBudgetForecast } = setup({ householdCurrency: "ZMW" }, "budget-zmw");
    save(payload("budget-zmw", "all_future"));
    expect(updateBudget.mutate).toHaveBeenCalledTimes(1);
    expect(updateBudget.mutate.mock.calls[0][0]).toEqual({ id: "budget-zmw", data: { amount: { amount: "250.00", currency: "ZMW" } }, deferSuccess: true });
    act(() => updateBudget.mutate.mock.calls[0][1].onSuccess());
    expect(updateBudgetForecast.mutate.mock.calls[0][0].data.amount).toEqual({ amount: "250.00", currency: "ZMW" });
  });

  it("updates a budget held in another currency in that currency, not the household's", () => {
    const { save, updateBudget } = setup({ householdCurrency: "ZMW" }, "budget-usd");
    save(payload("budget-usd", "all_future"));
    expect(updateBudget.mutate.mock.calls[0][0]).toEqual({ id: "budget-usd", data: { amount: { amount: "250.00", currency: "USD" } }, deferSuccess: true });
  });

  it("never creates a second budget over one the server reported unavailable", () => {
    const { save, createBudget, updateBudgetForecast } = setup({ householdCurrency: "ZMW", unavailableBudgets: [{
      id: "budget-hidden", name: "Travel", categoryId: "cat-1", categoryGroupId: null, currency: "USD",
      reason: { code: "BUDGET_CURRENCY_MISMATCH", message: "This budget's limit is in USD." } }] });
    save(payload(undefined, "all_future"));
    expect(createBudget.mutate).not.toHaveBeenCalled();
    expect(updateBudgetForecast.mutate).not.toHaveBeenCalled();
  });

  it("updates an existing budget's selected month in its own currency", () => {
    const { save, createBudget, updateBudget, updateBudgetForecast } = setup({ householdCurrency: "ZMW" }, "budget-usd");
    save(payload("budget-usd", "this_month"));
    expect(updateBudgetForecast.mutate).toHaveBeenCalledTimes(1);
    expect(updateBudgetForecast.mutate.mock.calls[0][0]).toEqual({
      id: "budget-usd",
      data: { year: 2026, month: 2, amount: { amount: "250.00", currency: "USD" }, applyScope: "this_month" },
    });
    expect(createBudget.mutate).not.toHaveBeenCalled();
    expect(updateBudget.mutate).not.toHaveBeenCalled();
  });

  it("creates a new budget in the household currency", () => {
    const { save, createBudget, updateBudgetForecast } = setup({ householdCurrency: "ZMW" });
    save(payload(undefined, "all_future"));
    expect(createBudget.mutate.mock.calls[0][0].amount).toEqual({ amount: "250.00", currency: "ZMW" });
    act(() => createBudget.mutate.mock.calls[0][1].onSuccess({ id: "budget-new", currency: "ZMW" }));
    expect(updateBudgetForecast.mutate.mock.calls[0][0]).toMatchObject({ id: "budget-new", data: { amount: { amount: "250.00", currency: "ZMW" } } });
  });

  it("creates a this-month-only budget in one call with no recurring default (A-16)", () => {
    const { save, createBudget, updateBudgetForecast } = setup({ householdCurrency: "ZMW" });
    save(payload(undefined, "this_month"));
    expect(createBudget.mutate).toHaveBeenCalledTimes(1);
    expect(createBudget.mutate.mock.calls[0][0]).toEqual({ name: "Groceries", categoryId: "cat-1",
      amount: { amount: "250.00", currency: "ZMW" }, period: "monthly", onlyFor: { year: 2026, month: 2 } });
    act(() => createBudget.mutate.mock.calls[0][1].onSuccess({ id: "budget-new", currency: "ZMW" }));
    expect(updateBudgetForecast.mutate).not.toHaveBeenCalled();
  });

  it("sends nothing while the household currency is still unknown", () => {
    const { save, createBudget, updateBudgetForecast } = setup({});
    save(payload(undefined, "all_future"));
    expect(createBudget.mutate).not.toHaveBeenCalled();
    expect(updateBudgetForecast.mutate).not.toHaveBeenCalled();
  });
});
