import { useState } from "react";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ImportTransactionsModal } from "../../accounts/ImportTransactionsModal";
import { IMPORT_REVIEW_REQUIRED } from "@/lib/api";

const { send } = vi.hoisted(() => ({ send: vi.fn() }));
vi.mock("@/hooks", () => ({
  useImportTransactions: () => {
    const [isPending, setPending] = useState(false);
    return { isPending, mutateAsync: async (input: unknown) => {
      setPending(true);
      try { return await send(input); }
      finally { setPending(false); }
    }};
  },
}));

const staleReview = Object.assign(new Error("Review required"), {
  code: IMPORT_REVIEW_REQUIRED,
  details: { possibleDuplicates: [{ row: 1, matchesTransactionId: "synthetic-match", match: {
    name: "Existing February entry", date: "2026-02-01", type: "income", amount: { amount: "1.00", currency: "ZMW" },
  } }] },
});

async function beginImport() {
  send.mockReset();
  let rejectReply!: (error: Error) => void;
  let resolveReply!: (reply: { imported: number }) => void;
  send.mockReturnValueOnce(new Promise((resolve, reject) => { resolveReply = resolve; rejectReply = reject; }));
  const onOpenChange = vi.fn();
  render(<ImportTransactionsModal accountId="account" accountName="Synthetic account" open onOpenChange={onOpenChange} />);
  const format = screen.getByLabelText("CSV date format");
  fireEvent.change(format, { target: { value: "DD/MM/YYYY" } });
  const data = "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags\n01/02/2026,Shop,,,,,1.00,";
  fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File([data], "synthetic.csv", { type: "text/csv" })] } });
  expect(await screen.findByText("2026-02-01")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Add 1 transactions" }));
  await waitFor(() => expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    decisions: [],
    transactions: [expect.objectContaining({ date: "2026-02-01" })],
  })));
  expect(screen.getByRole("button", { name: "Importing..." })).toBeDisabled();
  return { format, onOpenChange, finishReview: () => act(async () => { rejectReply(staleReview); }),
    finishSuccess: () => act(async () => { resolveReply({ imported: 1 }); }) };
}

describe("R09 account import review responds to the current draft", () => {
  it("shows a duplicate review for the unchanged submitted draft", async () => {
    const { finishReview } = await beginImport();
    await finishReview();
    expect(screen.getByTestId("account-import-review")).toHaveTextContent("Existing February entry");
    expect(screen.getByRole("button", { name: "Import with these choices" })).toBeEnabled();
  });

  it("does not attach an old duplicate review after changing date format", async () => {
    const { format, finishReview } = await beginImport();
    fireEvent.change(format, { target: { value: "MM/DD/YYYY" } });
    expect(await screen.findByText("2026-01-02")).toBeInTheDocument();
    await finishReview();
    expect(screen.getByText("2026-01-02")).toBeInTheDocument();
    expect(send).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("account-import-review")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add 1 transactions" })).toBeEnabled();
  });
});

describe("R09 account import success belongs to the submitted file", () => {
  it("closes the unchanged submitted draft after success", async () => {
    const { finishSuccess, onOpenChange } = await beginImport();
    await finishSuccess();
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    expect(screen.getByText("Upload a CSV File")).toBeInTheDocument();
  });

  it("keeps the replacement file after the earlier success arrives", async () => {
    const { finishSuccess, onOpenChange } = await beginImport();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    const data = "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags\n03/04/2026,Other shop,,,,,2.00,";
    fireEvent.change(document.querySelector('input[type="file"]')!, {
      target: { files: [new File([data], "replacement.csv", {type: "text/csv"})] },
    });
    expect(await screen.findByText("2026-04-03")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Importing..." })).toBeDisabled();
    await finishSuccess();
    expect(send).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByText("replacement.csv")).toBeInTheDocument();
    expect(screen.getByText("2026-04-03")).toBeInTheDocument();
  });
});