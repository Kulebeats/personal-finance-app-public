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

  const openFrom = (remaining: number, moveMoneyOptions: Options["moveMoneyOptions"]) => {
    const mutation = { mutate: vi.fn(), isPending: false };
    const options = { selectedYear: 2026, selectedMonth: 2, householdId: "household", moveMoneyOptions,
      createBudget: mutation, updateBudget: mutation, updateBudgetForecast: mutation, moveBudgetAmount: mutation } as unknown as Options;
    const { result } = renderHook(() => useBudgetModals(options));
    const item: BudgetCategory = { id: "cat", budgetId: "rent", name: "Rent", icon: () => null, budget: 100, actual: 100 - remaining, remaining };
    act(() => result.current.handleMoveMoney(item));
    return result.current.moveMoneyState;
  };
  const plain = [{ id: "dining" }, { id: "rent" }], flex = [{ id: "dining" }, { id: "flex", isFlexBucket: true }, { id: "rent" }];

  it.each([
    ["takes money from the budget that was clicked", 40, plain, { fromBudgetId: "rent", toBudgetId: "", amount: "" }],
    ["brings money to an overspent budget, from a source the user picks", -12.5, plain, { fromBudgetId: "", toBudgetId: "rent", amount: "12.50" }],
    ["takes money from the flex budget on the flex system", -12.5, flex, { fromBudgetId: "flex", toBudgetId: "rent", amount: "12.50" }],
  ])("%s", (_case, remaining, options, expected) => {
    expect(openFrom(remaining, options)).toMatchObject(expected);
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
