import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { GoalTransactionLinkList, type GoalLinkTransaction } from "../components/GoalTransactionLinkList";

const transaction = (id: string): GoalLinkTransaction => ({
  id, name: "Salary", date: "2026-12-01", amount: { amount: "50.00", currency: "ZMW" }, type: "income",
});

describe("GoalTransactionLinkList picker names (NEW-37)", () => {
  it("tells apart two transactions with the same name and date", () => {
    render(
      <GoalTransactionLinkList
        transactions={[transaction("one"), transaction("two")]}
        selectedIds={new Set()}
        onToggleSelected={vi.fn()}
        drafts={{}}
        updateDraft={vi.fn()}
        getDefaultLinkType={() => "contribution"}
        allowSpending
        canLink={() => true}
        formatDate={(value) => value ?? ""}
        formatCurrency={String}
        onLinkTransaction={vi.fn()}
        onBulkLink={vi.fn()}
        isBulkLinking={false}
        canSubmit
      />,
    );

    const names = screen.getAllByRole("combobox").map((picker) => picker.getAttribute("aria-label"));
    expect(names).toEqual([
      "Link type for transaction 1: Salary, 2026-12-01",
      "Link type for transaction 2: Salary, 2026-12-01",
    ]);
  });
});
