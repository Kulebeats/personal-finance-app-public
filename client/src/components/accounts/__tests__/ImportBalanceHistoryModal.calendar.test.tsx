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

describe("ImportBalanceHistoryModal keeps each file with the account it was chosen for", () => {
  const modal = (accountId: string, onOpenChange: (open: boolean) => void) =>
    <ImportBalanceHistoryModal open onOpenChange={onOpenChange} accountId={accountId} accountName="Checking" />;

  beforeEach(() => { mutateAsync.mockReset(); });

  it("drops the chosen file when another account is shown", async () => {
    const view = render(modal("first-account", vi.fn()));
    await chooseCsv();
    view.rerender(modal("second-account", vi.fn()));
    expect(screen.getByRole("button", { name: "Add 0 entries" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Browse Files" })).toBeVisible();
  });

  it("leaves a newer file alone when an earlier import finishes", async () => {
    const first = Promise.withResolvers<{ imported: number }>();
    mutateAsync.mockReturnValueOnce(first.promise);
    const onOpenChange = vi.fn();
    render(modal("first-account", onOpenChange));
    fireEvent.click(await chooseCsv());
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await chooseCsv();
    await act(async () => { first.resolve({ imported: 1 }); });
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Add 1 entries" })).toBeEnabled();
  });

  it("lets go of the chosen file when something else is dropped", async () => {
    render(modal("first-account", vi.fn()));
    await chooseCsv();
    fireEvent.drop(document.querySelector(".border-dashed")!,
      { dataTransfer: { files: [new File(["x"], "statement.pdf", { type: "application/pdf" })] } });
    expect(screen.getByText("Please upload a CSV file")).toBeVisible();
    expect(screen.getByRole("button", { name: "Add 0 entries" })).toBeDisabled();
  });

  it("ignores a slow read of a file that was replaced or removed", async () => {
    const reads: FileReader[] = [];
    vi.spyOn(FileReader.prototype, "readAsText").mockImplementation(function (this: FileReader) { reads.push(this); });
    const finish = (read: FileReader, amount: string) => act(() => {
      read.onload?.({ target: { result: `Date,Amount\n2026-03-02,${amount}` } } as unknown as ProgressEvent<FileReader>);
    });
    render(modal("first-account", vi.fn()));
    const drop = (name: string) => fireEvent.drop(document.querySelector(".border-dashed")!,
      { dataTransfer: { files: [new File([""], name, { type: "text/csv" })] } });
    drop("a.csv");
    drop("b.csv");
    finish(reads[1], "2.00");
    finish(reads[0], "1.00");
    expect(screen.getByText("b.csv")).toBeVisible();
    expect(screen.getByRole("cell", { name: "2.00" })).toBeVisible();
    expect(screen.queryByRole("cell", { name: "1.00" })).not.toBeInTheDocument();

    drop("c.csv");
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    finish(reads[2], "3.00");
    expect(screen.getByRole("button", { name: "Add 0 entries" })).toBeDisabled();
    vi.restoreAllMocks();
  });

  it("accepts a dropped CSV that Windows labels as a spreadsheet", async () => {
    render(modal("first-account", vi.fn()));
    const file = new File(["Date,Amount\n2026-03-02,5.00"], "balance.CSV", { type: "application/vnd.ms-excel" });
    fireEvent.drop(screen.getByText("Upload a CSV File"), { dataTransfer: { files: [file] } });
    expect(await screen.findByRole("button", { name: "Add 1 entries" })).toBeEnabled();
  });
});
