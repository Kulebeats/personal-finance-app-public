import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ImportBalanceHistoryModal } from "../ImportBalanceHistoryModal";

const mutateAsync = vi.hoisted(() => vi.fn());
vi.mock("@/hooks", () => ({
  useImportBalanceHistory: () => ({ mutateAsync, isPending: false }),
}));

async function chooseCsv() {
  const input = document.querySelector<HTMLInputElement>("#balance-csv-upload");
  expect(input).toBeInstanceOf(HTMLInputElement);
  const file = new File(["Date,Amount\n2027-01-01,150.75"], "balance.csv", { type: "text/csv" });
  fireEvent.change(input!, { target: { files: [file] } });
  const submit = await screen.findByRole("button", { name: "Add 1 entries" });
  expect(submit).toBeEnabled();
  return submit;
}

describe("ImportBalanceHistoryModal submits dates for household calendar validation", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-31T22:30:00Z"));
    mutateAsync.mockReset();
  });

  afterEach(() => { vi.useRealTimers(); });

  it("submits the literal CSV date while the browser is still on the previous UTC day", async () => {
    mutateAsync.mockResolvedValue({ imported: 1 });
    const onOpenChange = vi.fn();
    render(<ImportBalanceHistoryModal open onOpenChange={onOpenChange} accountId="signed-account" accountName="Checking" />);

    fireEvent.click(await chooseCsv());

    expect(mutateAsync).toHaveBeenCalledExactlyOnceWith({
      id: "signed-account", data: [{ date: "2027-01-01", amount: "150.75" }],
    });
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("keeps the preview available after the server refuses the date", async () => {
    mutateAsync.mockRejectedValueOnce(new Error("Future dates are not supported"));
    const onOpenChange = vi.fn();
    render(<ImportBalanceHistoryModal open onOpenChange={onOpenChange} accountId="signed-account" accountName="Checking" />);
    const submit = await chooseCsv();

    await act(async () => { fireEvent.click(submit); });

    expect(mutateAsync).toHaveBeenCalledOnce();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Add 1 entries" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled();
  });
});
