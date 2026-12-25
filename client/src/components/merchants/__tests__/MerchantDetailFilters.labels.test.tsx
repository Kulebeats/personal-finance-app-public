import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { MerchantDetailFilters } from "../detail/MerchantDetailFilters";

describe("MerchantDetailFilters", () => {
  it("names every filter by its visible label, so each value reaches its own handler", () => {
    const handlers = {
      onStartDateChange: vi.fn(), onEndDateChange: vi.fn(), onGroupByChange: vi.fn(),
      onCategoryChange: vi.fn(), onMinAmountChange: vi.fn(), onMaxAmountChange: vi.fn(),
    };
    render(<MerchantDetailFilters startDate="2026-01-01" endDate="2026-06-30" groupBy="month" categoryId="all"
      minAmount="" maxAmount="" categories={[]} {...handlers} />);

    fireEvent.change(screen.getByLabelText("From"), { target: { value: "2026-02-01" } });
    fireEvent.change(screen.getByLabelText("To"), { target: { value: "2026-05-31" } });
    fireEvent.change(screen.getByLabelText("Group by"), { target: { value: "day" } });
    fireEvent.change(screen.getByLabelText("Min amount"), { target: { value: "10" } });
    fireEvent.change(screen.getByLabelText("Max amount"), { target: { value: "90" } });

    expect(handlers.onStartDateChange).toHaveBeenCalledWith("2026-02-01");
    expect(handlers.onEndDateChange).toHaveBeenCalledWith("2026-05-31");
    expect(handlers.onGroupByChange).toHaveBeenCalledWith("day");
    expect(handlers.onMinAmountChange).toHaveBeenCalledWith("10");
    expect(handlers.onMaxAmountChange).toHaveBeenCalledWith("90");
    expect(screen.getByRole("combobox", { name: "Category" })).toBeInTheDocument();
  });
});
