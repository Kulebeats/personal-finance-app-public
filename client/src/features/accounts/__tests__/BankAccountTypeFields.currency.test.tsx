import { useState } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { BankAccountTypeFields } from "../components/form/BankAccountTypeFields";

const choices = [
  ["GBP", "£ - British Pound"],
  ["EUR", "€ - Euro"],
  ["ZMW", "K - Zambian Kwacha"],
  ["USD", "$ - US Dollar"],
  ["ZAR", "R - South African Rand"],
  ["BWP", "P - Botswana Pula"],
] as const;

it.each(choices)("shows the correct %s label in the picker and after selection", async (code, label) => {
  const onCurrencyChange = vi.fn<(value: string) => void>();

  function BankFields() {
    const [currency, setCurrency] = useState<string>(code === "ZMW" ? "USD" : "ZMW");
    return <BankAccountTypeFields
      accountSubType="checking"
      onAccountSubTypeChange={() => {}}
      currency={currency}
      onCurrencyChange={value => {
        onCurrencyChange(value);
        setCurrency(value);
      }}
    />;
  }

  render(<BankFields />);
  const trigger = screen.getByRole("combobox", { name: "Currency" });
  fireEvent.keyDown(trigger, { key: "Enter" });
  const picker = await screen.findByRole("listbox");
  const option = within(picker).getByRole("option", { name: label });
  expect(option).toBeVisible();
  expect(option.textContent).toBe(label);
  expect(onCurrencyChange).not.toHaveBeenCalled();

  fireEvent.keyDown(option, { key: "Enter" });
  const selected = await screen.findByRole("combobox", { name: "Currency" });
  await waitFor(() => expect(selected.textContent).toBe(label));
  expect(selected).toBeVisible();
  expect(onCurrencyChange.mock.calls).toEqual([[code]]);
});
