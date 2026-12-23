import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";

import { ForecastEditModal } from "../components/ForecastEditModal";

const draft = {
  budgetId: "budget-1",
  budgetName: "Groceries",
  year: 2026,
  month: 12,
  amount: "",
  currency: "ZMW",
};

it("explains a missing forecast amount and lets the user save a genuine zero", async () => {
  const onSave = vi.fn();
  const user = userEvent.setup();
  render(<ForecastEditModal isOpen data={draft} defaultApplyScope="all_future"
    onClose={vi.fn()} onSave={onSave} isSaving={false} />);
  const amount = screen.getByLabelText("Budget Amount");
  const save = screen.getByRole("button", { name: "Save" });

  await user.click(save);
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a budget amount.");
  expect(amount).toHaveAttribute("aria-invalid", "true");
  expect(amount).toHaveAccessibleDescription("Enter a budget amount.");
  expect(amount).toHaveFocus();
  expect(onSave).not.toHaveBeenCalled();

  fireEvent.change(amount, { target: { value: "0" } });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await user.click(save);
  expect(onSave).toHaveBeenCalledExactlyOnceWith({
    budgetId: draft.budgetId, year: 2026, month: 12, amount: "0", currency: "ZMW", applyScope: "all_future",
  });
});

it("explains an incomplete currency before submitting and accepts the correction", async () => {
  const onSave = vi.fn();
  const user = userEvent.setup();
  render(<ForecastEditModal isOpen data={{ ...draft, amount: "12.50", currency: null }}
    defaultApplyScope="this_month" onClose={vi.fn()} onSave={onSave} isSaving={false} />);
  const currency = screen.getByLabelText("Currency");
  await user.type(currency, "us");
  await user.click(screen.getByRole("button", { name: "Save" }));

  expect(screen.getByRole("alert")).toHaveTextContent("Enter a three-letter currency code, such as ZMW.");
  expect(currency).toHaveAttribute("aria-invalid", "true");
  expect(currency).toHaveFocus();
  expect(onSave).not.toHaveBeenCalled();

  await user.type(currency, "d");
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(onSave).toHaveBeenCalledExactlyOnceWith({
    budgetId: draft.budgetId, year: 2026, month: 12, amount: "12.50", currency: "USD", applyScope: "this_month",
  });
});

it.each(["-1", "0.001"])("explains an invalid forecast amount of %s without submitting", async value => {
  const onSave = vi.fn();
  const user = userEvent.setup();
  render(<ForecastEditModal isOpen data={{ ...draft, amount: value }} defaultApplyScope="this_month"
    onClose={vi.fn()} onSave={onSave} isSaving={false} />);
  await user.click(screen.getByRole("button", { name: "Save" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Enter a non-negative amount with up to two decimal places.");
  expect(screen.getByLabelText("Budget Amount")).toHaveFocus();
  expect(onSave).not.toHaveBeenCalled();
});
