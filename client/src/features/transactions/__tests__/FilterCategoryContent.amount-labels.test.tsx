import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { FilterCategoryContent } from "../components/AdvancedFilterPopover/components/FilterCategoryContent";
import { defaultFilters } from "../types";

describe("FilterCategoryContent amount", () => {
  it.each([
    ["Min Amount", "amountMin"],
    ["Max Amount", "amountMax"],
  ])("names the %s field by its label and updates %s", (label, key) => {
    const updateFilter = vi.fn();
    render(
      <FilterCategoryContent selectedCategory="amount" tempFilters={defaultFilters} updateFilter={updateFilter}
        toggleTagSelection={vi.fn()} categories={[]} accounts={[]} tags={[]} />,
    );

    fireEvent.change(screen.getByLabelText(label), { target: { value: "25" } });

    expect(updateFilter).toHaveBeenCalledWith(key, 25);
  });
});
