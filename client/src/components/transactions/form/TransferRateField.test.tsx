import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useForm } from "react-hook-form";
import { describe, expect, it } from "vitest";
import { Form } from "@/components/ui/form";
import type { Account } from "@/lib/api";
import type { TransactionFormValues } from "./schema";
import { TransferRateField } from "./TransferRateField";
import { isTransferRate, storedTransferRate, transferReceived } from "./transferRate";

const account = (id: string, name: string, currency: string): Account => ({
  id, name, currency, householdId: "household", type: "checking", balance: "100.00", initialBalance: "0.00",
  isAsset: true, isPrivate: false,
} as Account);
const accounts = [account("dollars", "Dollars", "USD"), account("wallet", "Wallet", "ZMW"), account("cash", "Cash", "ZMW")];

function Harness({ values }: { values: Partial<TransactionFormValues> }) {
  const form = useForm<TransactionFormValues>({ defaultValues: { type: "transfer", amount: "10.00", ...values } });
  return <Form {...form}><TransferRateField form={form} accounts={accounts} /></Form>;
}

describe("the exchange rate on a transfer", () => {
  it("asks for the rate between two currencies and says what arrives", async () => {
    render(<Harness values={{ accountId: "dollars", toAccountId: "wallet" }} />);

    const rate = screen.getByLabelText("Exchange rate (ZMW for 1 USD)");
    expect(screen.getByText("Dollars and Wallet hold different currencies.")).toBeVisible();
    await userEvent.type(rate, "26.5");
    expect(screen.getByText(/^Wallet receives K\s?265\.00\.$/)).toBeVisible();
  });

  it.each([
    ["one currency", { accountId: "wallet", toAccountId: "cash" }],
    ["no destination yet", { accountId: "dollars" }],
    ["an expense", { type: "expense" as const, accountId: "dollars", toAccountId: "wallet" }],
  ])("is not shown for %s", (_case, values) => {
    render(<Harness values={values} />);
    expect(screen.queryByRole("textbox")).not.toBeInTheDocument();
  });

  it("accepts only the rates the server accepts", () => {
    expect(["26.5", "0.00000001", "1"].filter(isTransferRate)).toEqual(["26.5", "0.00000001", "1"]);
    expect(["", "0", "0.000", "-1", "1e3", "1,000", "0.123456789", "abc"].filter(isTransferRate)).toEqual([]);
  });

  it("rounds what arrives half up to the cent, without floating-point drift", () => {
    expect(transferReceived("1.05", "0.1", "ZMW")).toEqual({ amount: "0.11", currency: "ZMW" });
    expect(transferReceived("10.00", "0.03774", "USD")).toEqual({ amount: "0.38", currency: "USD" });
    expect(transferReceived("", "26.5", "ZMW")).toBeNull();
  });

  it("shows a stored rate without its padding", () => {
    expect(["25.50000000", "10.00000000", "0.00000001", null].map(storedTransferRate)).toEqual(["25.5", "10", "0.00000001", ""]);
  });
});
