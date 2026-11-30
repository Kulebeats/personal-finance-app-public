import { useState } from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
  const dialog = (accountId: string, open: boolean) =>
    <ImportTransactionsModal accountId={accountId} accountName={accountId} open={open} onOpenChange={onOpenChange} />;
  const { rerender } = render(dialog("account", true));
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
  return { format, onOpenChange, show: (accountId: string, open = true) => rerender(dialog(accountId, open)),
    finishReview: () => act(async () => { rejectReply(staleReview); }),
    finishSuccess: () => act(async () => { resolveReply({ imported: 1 }); }) };
}

async function uploadReplacement() {
  const data = "Date,Merchant,Category,Account,Original Statement,Notes,Amount,Tags\n2026-04-03,Other shop,,,,,2.00,";
  fireEvent.change(document.querySelector('input[type="file"]')!, {
    target: { files: [new File([data], "replacement.csv", { type: "text/csv" })] },
  });
  expect(await screen.findByText("2026-04-03")).toBeInTheDocument();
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

  it("does not attach an old account's duplicate review to a different account", async () => {
    const { finishReview, show } = await beginImport();
    show("replacement account");
    expect(screen.getByText("Upload a CSV File")).toBeInTheDocument();
    await finishReview();
    expect(screen.queryByTestId("account-import-review")).not.toBeInTheDocument();
    await uploadReplacement();
    send.mockResolvedValueOnce({ imported: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Add 1 transactions" }));
    await waitFor(() => expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      id: "replacement account", decisions: [], transactions: [expect.objectContaining({ date: "2026-04-03" })],
    })));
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

  it("keeps the dialog open after the parent closes and reopens the same account", async () => {
    const { finishSuccess, onOpenChange, show } = await beginImport();
    show("account", false);
    show("account");
    expect(screen.getByText("Upload a CSV File")).toBeInTheDocument();
    await finishSuccess();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(screen.getByText("Upload a CSV File")).toBeInTheDocument();
  });

  it("invalidates a cancelled draft before the parent's open prop changes", async () => {
    const { finishSuccess, onOpenChange } = await beginImport();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
    await finishSuccess();
    expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  });

  it("does not close after the member changes whether to adjust the balance", async () => {
    const { finishSuccess, onOpenChange } = await beginImport();
    const adjustBalance = screen.getByRole("switch", { name: "Adjust account's balance" });
    fireEvent.click(adjustBalance);
    expect(adjustBalance).toBeChecked();
    await finishSuccess();
    expect(adjustBalance).toBeChecked();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("keeps new skip decisions when an earlier reviewed submission completes", async () => {
    const { finishReview, onOpenChange } = await beginImport();
    await finishReview();
    const skip = screen.getByRole("checkbox", { name: /Skip row 1: Shop/ });
    expect(skip).toBeChecked();
    let finishRetry!: (reply: { imported: number }) => void;
    send.mockReturnValueOnce(new Promise(resolve => { finishRetry = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Import with these choices" }));
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      decisions: [{ row: 1, matchesTransactionId: "synthetic-match", decision: "skip" }],
    }));
    fireEvent.click(skip);
    expect(skip).not.toBeChecked();
    await act(async () => { finishRetry({ imported: 0 }); });
    expect(screen.getByRole("checkbox", { name: /Skip row 1: Shop/ })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Import with these choices" })).toBeEnabled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("reports the posted result while a newer skip choice remains prospective", async () => {
    const { finishReview, format, onOpenChange } = await beginImport();
    await finishReview();
    const skip = screen.getByRole("checkbox", { name: /Skip row 1: Shop/ });
    fireEvent.click(skip);
    expect(skip).not.toBeChecked();
    let finishPost!: (reply: { imported: number }) => void;
    send.mockReturnValueOnce(new Promise(resolve => { finishPost = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Import with these choices" }));
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      decisions: [{ row: 1, matchesTransactionId: "synthetic-match", decision: "post" }],
    }));
    expect(screen.getByRole("button", { name: "Importing..." })).toBeDisabled();
    fireEvent.click(skip);
    expect(skip).toBeChecked();
    await act(async () => { finishPost({ imported: 1 }); });

    const review = within(screen.getByTestId("account-import-review"));
    expect(review.getByRole("checkbox", { name: /Skip row 1: Shop/ })).toBeChecked();
    expect(screen.getByRole("button", { name: "Import with these choices" })).toBeEnabled();
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledTimes(2);
    expect(review.getByRole("status")).toHaveTextContent("Last successful submission added 1 transaction.");
    expect(review.getByText("These choices apply to your next submission.")).toBeVisible();
    expect(review.queryByText(/Nothing has been imported yet/)).not.toBeInTheDocument();

    send.mockRejectedValueOnce(new Error("Import failed"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Import with these choices" })); });
    expect(send).toHaveBeenCalledTimes(3);
    expect(review.getByRole("status")).toHaveTextContent("Last successful submission added 1 transaction.");
    expect(review.getByRole("checkbox", { name: /Skip row 1: Shop/ })).toBeChecked();
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.change(format, { target: { value: "MM/DD/YYYY" } });
    expect(await screen.findByText("2026-01-02")).toBeInTheDocument();
    const originalMatch = staleReview.details.possibleDuplicates[0];
    send.mockRejectedValueOnce(Object.assign(new Error("Review required"), {
      code: IMPORT_REVIEW_REQUIRED,
      details: { possibleDuplicates: [{ ...originalMatch, matchesTransactionId: "january-match",
        match: { ...originalMatch.match, name: "Existing January entry", date: "2026-01-02" } }] },
    }));
    fireEvent.click(screen.getByRole("button", { name: "Add 1 transactions" }));
    const freshReview = within(await screen.findByTestId("account-import-review"));
    expect(freshReview.getByText(/Existing January entry/)).toBeVisible();
    expect(freshReview.getByText("Nothing has been imported yet from the submission that requested this review.")).toBeVisible();
    expect(freshReview.queryByRole("status")).not.toBeInTheDocument();
  });

  it("keeps a reviewed result out of a replacement file's draft", async () => {
    const { finishReview, onOpenChange } = await beginImport();
    await finishReview();
    fireEvent.click(screen.getByRole("checkbox", { name: /Skip row 1: Shop/ }));
    let finishPost!: (reply: { imported: number }) => void;
    send.mockReturnValueOnce(new Promise(resolve => { finishPost = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Import with these choices" }));
    expect(send).toHaveBeenNthCalledWith(2, expect.objectContaining({
      decisions: [{ row: 1, matchesTransactionId: "synthetic-match", decision: "post" }],
    }));
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    await uploadReplacement();
    await act(async () => { finishPost({ imported: 1 }); });

    expect(screen.getByText("replacement.csv")).toBeInTheDocument();
    expect(screen.queryByTestId("account-import-review")).not.toBeInTheDocument();
    expect(screen.queryByText("Last successful submission added 1 transaction.")).not.toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();
  });
});
