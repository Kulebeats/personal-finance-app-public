import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TransactionSummaryPanel } from "../TransactionSummaryPanel";

it("downloads the listed transactions from the detail view", () => {
  const onDownload = vi.fn();
  render(<TransactionSummaryPanel income="10.00" expenses="4.00" netFlow="6.00" transactionCount={2} currency="ZMW"
    isCollapsed={false} onToggle={vi.fn()} onDownload={onDownload} />);
  fireEvent.click(screen.getByRole("button", { name: "Next summary view" }));
  fireEvent.click(screen.getByRole("button", { name: "Download CSV" }));
  expect(onDownload).toHaveBeenCalledTimes(1);
});
