/** Which budgets the Move money dialog opens on, and which it lets money go to. */
import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime } from "@/lib/operation-lifetime";
import { MoveMoneyModal } from "../components/MoveMoneyModal";
import { useBudgetModals } from "../hooks/useBudgetModals";
import type { BudgetCategory } from "../types";

type Options = Parameters<typeof useBudgetModals>[0];

describe("useBudgetModals move targets", () => {
  let operation: OperationLifetime;
  beforeEach(() => {
    operation = createOperationLifetime({ subject: "member", household: "household" });
    activateOperationLifetime(operation);
  });
  afterEach(() => retireOperationLifetime(operation));

  const openFrom = (remaining: number, moveMoneyOptions: Options["moveMoneyOptions"], confirmedBudgetSystem: Options["confirmedBudgetSystem"]) => {
    const mutation = { mutate: vi.fn(), isPending: false };
    const options = { selectedYear: 2026, selectedMonth: 2, householdId: "household", moveMoneyOptions, confirmedBudgetSystem,
      createBudget: mutation, updateBudget: mutation, updateBudgetForecast: mutation, moveBudgetAmount: mutation } as unknown as Options;
    const { result, rerender } = renderHook((changed: Partial<Options>) => useBudgetModals({ ...options, ...changed }), { initialProps: {} });
    const item: BudgetCategory = { id: "cat", budgetId: "rent", name: "Rent", icon: () => null, budget: 100, actual: 100 - remaining, remaining };
    act(() => result.current.handleMoveMoney(item));
    return { state: () => result.current.moveMoneyState, rerender };
  };
  const plain = [{ id: "dining" }, { id: "rent" }], flex = [{ id: "dining" }, { id: "flex", isFlexBucket: true }, { id: "rent" }];

  it.each([
    ["takes money from the budget that was clicked", 40, plain, "category", { fromBudgetId: "rent", toBudgetId: "", amount: "" }],
    ["brings money to an overspent budget, from a source the user picks", -12.5, plain, "category", { fromBudgetId: "", toBudgetId: "rent", amount: "12.50" }],
    ["takes money from the flex budget on the flex system", -12.5, flex, "flex", { fromBudgetId: "flex", toBudgetId: "rent", amount: "12.50" }],
  ] as const)("%s", (_case, remaining, options, system, expected) => {
    expect(openFrom(remaining, [...options], system).state()).toMatchObject(expected);
  });

  it("opens nothing until the budget settings are known", () => {
    expect(openFrom(-12.5, flex, undefined).state()).toBeNull();
  });

  it.each([
    ["the budget system", { confirmedBudgetSystem: "category" }],
    ["the flex budget", { moveMoneyOptions: [{ id: "dining" }, { id: "new-flex", isFlexBucket: true }, { id: "rent" }] }],
    ["whether the settings are known", { confirmedBudgetSystem: undefined }],
  ] as const)("drops an open move when %s changes", (_case, changed) => {
    const { state, rerender } = openFrom(-12.5, flex, "flex");
    expect(state()).not.toBeNull();
    rerender(changed as Partial<Options>);
    expect(state()).toBeNull();
  });
});

describe("MoveMoneyModal", () => {
  const options = [
    { id: "food", name: "Groceries", currency: "ZMW" }, { id: "rent", name: "Rent", currency: "ZMW" },
    { id: "travel", name: "Travel", currency: "USD" },
  ];
  const open = (initial: { initialFromId?: string; initialToId?: string }) => render(
    <MoveMoneyModal isOpen onClose={vi.fn()} options={options} {...initial} initialAmount="5" defaultApplyScope="this_month"
      onMove={vi.fn()} isSaving={false} />);

  it("offers only destinations in the source budget's currency", () => {
    open({ initialFromId: "food" });
    fireEvent.click(screen.getByLabelText("To"));
    expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["Rent"]);
  });

  it("drops a destination the chosen source cannot pay in its own currency", () => {
    open({ initialToId: "rent" });
    expect(screen.getByLabelText("To")).toHaveTextContent("Rent");
    fireEvent.click(screen.getByLabelText("From"));
    fireEvent.click(screen.getByRole("option", { name: "Travel" }));
    expect(screen.getByLabelText("To")).toHaveTextContent("Select destination budget");
    expect(screen.getByRole("button", { name: "Move" })).toBeDisabled();
  });
});
