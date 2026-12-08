import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { clearCsrfToken } from "@/lib/api";
import { ImportWizardProvider, useImportWizard } from "../ImportWizardContext";
import type { ExecuteImportPayload, ImportExecutionResult, ImportPreviewPayload, ImportPreviewResult } from "../importApi";
import { ProgressModal } from "../steps/ProgressModal";
import { ReviewStep } from "../steps/ReviewStep";

const accountId = "1293eb55-331a-4a8b-a9b1-9389fed03616";
const importId = "58e8d12c-e338-43cc-963f-b18a81bf1ae4";
const locallyValidRows = [
  { Date: "2026-04-03", Amount: "-4.50" },
  { Date: "2026-02-28", Amount: "-8.50" },
];
const correctedRows = [locallyValidRows[0], { ...locallyValidRows[1], Date: "2026-03-01" }];

type ExecuteResponse = ImportExecutionResult & Pick<ImportPreviewResult, "errors">;

const completed: ExecuteResponse = {
  importId, replayed: false, imported: 2, duplicate: 0, skipped: 0, failed: 0, deleted: 0, errors: [],
};

// Both source dates pass preflight so this witness reaches the real response handler.
const rejected: ExecuteResponse = {
  ...completed, imported: 0, failed: 1,
  errors: [{ rowIndex: 2, field: "date", value: "2026-02-30", reason: "Invalid date: the calendar day does not exist" }],
};

function WizardHarness() {
  const wizard = useImportWizard();
  const reviewFile = (filename: string, rows: typeof locallyValidRows) => {
    wizard.openWizard(accountId);
    const csv = ["Date,Amount", ...rows.map(row => `${row.Date},${row.Amount}`)].join("\n");
    wizard.setFile(new File([csv], filename, { type: "text/csv" }));
    wizard.setParsedData({ format: "csv", headers: ["Date", "Amount"], rows });
    wizard.updateMapping("date", "Date");
    wizard.updateMapping("amount", "Amount");
    wizard.setStep("review");
  };
  return <>
    <button type="button" onClick={() => reviewFile("statement.csv", locallyValidRows)}>Open statement CSV</button>
    <button type="button" onClick={() => reviewFile("corrected.csv", correctedRows)}>Open corrected CSV</button>
    {wizard.isOpen && (wizard.currentStep === "progress" ? <ProgressModal /> : <ReviewStep />)}
  </>;
}

function jsonResponse(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "Content-Type": "application/json" } });
}

function mountWizard(...responses: unknown[]) {
  clearCsrfToken();
  const submitted: ExecuteImportPayload[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/csrf-token") return jsonResponse({ csrfToken: "synthetic-token" });
    if (init?.method !== "POST" || typeof init.body !== "string") throw new Error(`Unexpected test request: ${input}`);
    if (String(input) === "/api/import/preview") {
      const payload: ImportPreviewPayload = JSON.parse(init.body);
      const rows = (payload.rows ?? []).map((row, i) => ({
        ordinal: i + 1, date: row.Date, type: "expense" as const, amount: row.Amount.slice(1),
        merchant: "Synthetic merchant", notes: null, reference: null, status: "new" as const,
      }));
      return jsonResponse({
        identityVersion: "synthetic", fingerprint: "preview", dateFormat: payload.dateFormat ?? "auto",
        strategy: payload.strategy, accountCurrency: "USD", rows, errors: [], removals: [],
        counts: { new: rows.length, duplicate: 0, candidate: 0, conflict: 0, failed: 0 },
      } satisfies ImportPreviewResult);
    }
    if (String(input) === "/api/import/execute") {
      const response = responses[submitted.length];
      submitted.push(JSON.parse(init.body));
      if (!response) throw new Error("Unexpected extra execute request");
      return jsonResponse(response);
    }
    throw new Error(`Unexpected test endpoint: ${input}`);
  }));
  const client = new QueryClient({ defaultOptions: { queries: {
    retry: false, gcTime: 0, queryFn: async () => ({
      success: true, data: [{ id: accountId, name: "Synthetic checking", type: "checking" }],
    }),
  } } });
  render(<QueryClientProvider client={client}><ImportWizardProvider>
    <WizardHarness />
  </ImportWizardProvider></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Open statement CSV" }));
  return submitted;
}

async function submitFromReview() {
  const submit = await screen.findByRole("button", { name: "Import Transactions" });
  await waitFor(() => expect(submit).toBeEnabled());
  fireEvent.click(submit);
}

function terminalAction() {
  return screen.findByRole("button", { name: /^(?:done|try again|retry|.*review.*)$/i }, { timeout: 4_000 });
}

async function expectRejected() {
  const action = await terminalAction();
  expect(screen.queryByRole("heading", { name: /\bsuccess(?:ful(?:ly)?)?\b/i })).not.toBeInTheDocument();
  expect(action).toHaveAccessibleName(/try again|retry|review/i);
  expect(screen.getAllByText(/\b(?:row|line)\s*[:#]?\s*2\b/i)[0]).toBeVisible();
  expect(screen.getAllByText(/2026-02-30|calendar day.*(?:not exist|invalid)|(?:invalid|impossible).*date/i)[0]).toBeVisible();
  return action;
}

function expectCount(label: string, count: number) {
  expect(screen.getByText(label).parentElement).toHaveTextContent(new RegExp(`\\b${count}\\b`));
}

afterEach(() => {
  clearCsrfToken();
  vi.unstubAllGlobals();
});

describe("global CSV wizard execute response", () => {
  it("shows the server's indexed date rejection after posting locally valid rows", async () => {
    const submitted = mountWizard(rejected, { ...rejected, replayed: true }, {
      ...completed, importId: "a9074958-93d8-43ea-9ba1-00969dc767a5",
    });
    await submitFromReview();
    await waitFor(() => expect(submitted).toHaveLength(1), { timeout: 4_000 });
    expect(submitted[0]).toMatchObject({
      targetAccountId: accountId, strategy: "prioritize_coppercoin", fileName: "statement.csv",
      mapping: { date: "Date", amount: "Amount" }, dateFormat: "auto", rows: locallyValidRows, batchId: expect.any(String),
    });
    const retry = await expectRejected();

    fireEvent.click(retry);
    await submitFromReview();
    await expectRejected();
    expect(submitted).toHaveLength(2);
    expect(submitted[1]).toEqual(submitted[0]);

    fireEvent.click(screen.getByRole("button", { name: "Open corrected CSV" }));
    await submitFromReview();
    expect(await terminalAction()).toHaveAccessibleName(/\bdone\b/i);
    expect(submitted).toHaveLength(3);
    expect(submitted[2]).toMatchObject({ fileName: "corrected.csv", rows: correctedRows, batchId: expect.any(String) });
    expect(submitted[2].batchId).not.toBe(submitted[0].batchId);
    expectCount("Imported:", 2);
  }, 12_000);

  it("completes a duplicate-only response with zero new postings", async () => {
    const submitted = mountWizard({ ...completed, imported: 0, duplicate: 2 });
    await submitFromReview();
    expect(await terminalAction()).toHaveAccessibleName(/\bdone\b/i);
    expect(submitted).toHaveLength(1);
    expectCount("Imported:", 0);
    expectCount("Already imported:", 2);
  });

  it("reports the imported row and error count of a historical partial replay", async () => {
    const submitted = mountWizard({ ...rejected, imported: 1, replayed: true });
    await submitFromReview();
    expect(await terminalAction()).toHaveAccessibleName(/\bdone\b/i);
    expect(submitted).toHaveLength(1);
    expectCount("Imported:", 1);
    expectCount("Rows with errors:", 1);
  });

  it("shows the valid date error when stored replay details include malformed rows", async () => {
    const submitted = mountWizard({
      ...rejected, replayed: true,
      errors: [
        null,
        { rowIndex: 0, field: "date", reason: "Invalid row number" },
        ...rejected.errors,
        { rowIndex: 3, field: " ", reason: "Missing field" },
        { rowIndex: 4, field: "date", reason: " " },
        null,
      ],
    });
    await submitFromReview();
    await waitFor(() => expect(submitted).toHaveLength(1), { timeout: 4_000 });
    await expectRejected();
    const errors = within(screen.getByRole("list", { name: "Rows with errors" }));
    expect(errors.getAllByRole("listitem")).toHaveLength(1);
  });
});
