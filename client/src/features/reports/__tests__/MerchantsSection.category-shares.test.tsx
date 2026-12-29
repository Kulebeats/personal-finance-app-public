import { cleanup, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MerchantsSection } from "../components/MerchantsSection";
import type { MerchantFilters } from "../components/merchants.types";

vi.mock("../components/MerchantsSection/components/MerchantsChartsRow", () => ({ MerchantsChartsRow: () => null }));
vi.mock("../components/MerchantsSection/components/MerchantTrendChart", () => ({ MerchantTrendChart: () => null }));

afterEach(cleanup);

const money = (amount: string) => ({ amount, currency: "ZMW" });
const change = () => {};
const filters: MerchantFilters = {
  search: "", onSearchChange: change, minSpend: "", onMinSpendChange: change, maxSpend: "", onMaxSpendChange: change,
  range: "month", onRangeChange: change, customFrom: "", onCustomFromChange: change, customTo: "", onCustomToChange: change,
  categoryFilter: "all", onCategoryFilterChange: change, categoryOptions: [], limit: 25, onLimitChange: change,
  sort: "name_asc", onSortChange: change,
};

function show(dining: string, books: string, categoryTotal: string) {
  render(<MerchantsSection
    items={[
      { id: "cobalt", label: "Cobalt Books", value: money("20.00") },
      { id: "juniper", label: "Juniper Cafe", value: money("30.00") },
    ]}
    categoryItems={[
      { id: "dining", label: "Dining", value: money(dining) },
      { id: "books", label: "Books", value: money(books) },
    ]}
    total={money("100.00")}
    categoryTotal={money(categoryTotal)}
    trendData={[]}
    selectedMerchantId={null}
    selectedMerchantLabel={null}
    onMerchantSelect={change}
    isLoading={false}
    isCategoryLoading={false}
    isTrendLoading={false}
    filters={filters}
    currency="ZMW"
  />);
}

function table(heading: string) {
  const element = screen.getByRole("columnheader", { name: heading }).closest("table");
  if (!element) throw new Error(`Missing table for ${heading}`);
  return within(element);
}

function categoryRow(name: string) {
  return table("Merchant Category").getByRole("row", { name: new RegExp(`^${name}\\b`) });
}

function expectCategoryShares(dining: string, books: string) {
  const share = (name: string) => within(categoryRow(name)).getAllByRole("cell")[2].textContent?.replace(/\s/g, "");
  expect(share("Dining")).toBe(dining);
  expect(share("Books")).toBe(books);
}

it("shows zero category shares when spending and refunds cancel, while merchant shares still use their own total", () => {
  show("12.50", "-12.50", "0.00");
  expectCategoryShares("0.0%", "0.0%");
  expect(screen.getByText("Top merchant").parentElement).toHaveTextContent("Juniper Cafe");
  expect(screen.getByText("Top share").parentElement).toHaveTextContent(/^Top share\s*30\.0%$/);
  const rows = table("Merchant").getAllByRole("row").slice(1);
  expect(rows.map(row => within(row).getAllByRole("cell")[0].textContent)).toEqual(["Cobalt Books", "Juniper Cafe"]);
  expect(within(rows[0]).getAllByRole("cell")[2]).toHaveTextContent(/^20\.0%$/);
  expect(within(rows[1]).getAllByRole("cell")[2]).toHaveTextContent(/^30\.0%$/);
});

it("preserves a negative category share against a nonzero net total", () => {
  show("12.50", "-2.50", "10.00");
  expectCategoryShares("125.0%", "-25.0%");
  expect(within(categoryRow("Books")).getAllByRole("cell")[1]).toHaveTextContent(/-K\s*2\.50/);
});

it.each([
  ["200599999999999.99", "199400000000000.01", "50.1%", "49.9%"],
  ["200600000000000.01", "199399999999999.99", "50.2%", "49.8%"],
])("keeps exact percentages on either side of the rounding boundary for %s", (dining, books, diningShare, booksShare) => {
  // The one-cent offsets disappear as Numbers, so only exact inputs can distinguish the two outcomes.
  expect(Number(dining)).toBe(200600000000000);
  expect(Number(books)).toBe(199400000000000);
  show(dining, books, "400000000000000.00");
  expectCategoryShares(diningShare, booksShare);
});
