/**
 * @vitest-environment jsdom
 *
 * Move money, Edit Forecast and the walkthrough are real dialogs: named by
 * their title, closed by Escape, and focus returns to the control that opened
 * them. Move money shows the source budget's own currency.
 */
import { useState } from "react";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { BudgetWalkthrough } from "../components/BudgetWalkthrough";
import { ForecastEditModal } from "../components/ForecastEditModal";
import { MoveMoneyModal } from "../components/MoveMoneyModal";

const options = [
  { id: "kwacha", name: "Groceries", currency: "ZMW" },
  { id: "dollar", name: "Travel", currency: "USD" },
  { id: "unknown", name: "Old budget" },
];
const forecast = { budgetId: "kwacha", budgetName: "Groceries", year: 2026, month: 12, amount: "120.00", currency: "ZMW" };

function MoveMoney({ fromId = "kwacha", isSaving = false }: { fromId?: string; isSaving?: boolean }) {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setIsOpen(true)}>Open</button>
      <MoveMoneyModal isOpen={isOpen} onClose={() => setIsOpen(false)} options={options} initialFromId={fromId}
        defaultApplyScope="this_month" onMove={vi.fn()} isSaving={isSaving} />
    </>
  );
}

function Forecast() {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setIsOpen(true)}>Open</button>
      <ForecastEditModal isOpen={isOpen} onClose={() => setIsOpen(false)} data={isOpen ? forecast : null}
        defaultApplyScope="this_month" onSave={vi.fn()} isSaving={false} />
    </>
  );
}

function Walkthrough() {
  const [isOpen, setIsOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setIsOpen(true)}>Open</button>
      {isOpen && <BudgetWalkthrough onClose={() => setIsOpen(false)} />}
    </>
  );
}

describe("budget dialogs", () => {
  it.each([
    ["Move money", MoveMoney],
    ["Edit Forecast", Forecast],
    ["Welcome to Budgeting", Walkthrough],
  ] as const)("names %s, closes it on Escape and returns focus", async (name, Harness) => {
    const user = userEvent.setup();
    render(<Harness />);
    const opener = screen.getByRole("button", { name: "Open" });
    await user.click(opener);

    const dialog = screen.getByRole("dialog", { name });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveAccessibleDescription(/\S/);
    expect(dialog).toContainElement(document.activeElement as HTMLElement);

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("opens Edit Forecast in its amount field", async () => {
    const user = userEvent.setup();
    render(<Forecast />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByLabelText("Budget Amount")).toHaveFocus();
  });

  it.each([["kwacha", "K"], ["dollar", "$"], ["unknown", null]] as const)(
    "shows the currency of a %s source budget", async (fromId, symbol) => {
      const user = userEvent.setup();
      render(<MoveMoney fromId={fromId} />);
      await user.click(screen.getByRole("button", { name: "Open" }));

      const field = screen.getByLabelText("Amount").parentElement;
      expect(field?.textContent).toBe(symbol ?? "");
    });

  it("keeps Move money open while the move is being saved", async () => {
    const user = userEvent.setup();
    render(<MoveMoney isSaving />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog", { name: "Move money" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Close dialog" })).toBeDisabled();
  });

  it("walks through every step and then closes", async () => {
    const user = userEvent.setup();
    render(<Walkthrough />);
    await user.click(screen.getByRole("button", { name: "Open" }));
    for (const title of ["Income", "Fixed Expenses", "Flexible Expenses", "Savings & Goals", "Summary"]) {
      await user.click(screen.getByRole("button", { name: "Next Step" }));
      expect(screen.getByRole("dialog", { name: title })).toBeInTheDocument();
    }
    await user.click(screen.getByRole("button", { name: "Finish Setup" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
