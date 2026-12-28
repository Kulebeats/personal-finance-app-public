import { expect, it } from "vitest";
import { Money } from "../../../core/money";
import { footAnnualBreakdown } from "../annualBreakdown";

const row = (id: string, amount: string) => ({
  id, entityId: id, label: id, value: { amount, currency: "ZMW" }, percent: 0, entityType: "category" as const,
});
const amounts = (total: string, ...items: ReturnType<typeof row>[]) =>
  footAnnualBreakdown(items, new Money(total, "ZMW"), "ZMW").map(({ id, value }) => [id, value.amount]);

it("adds what the rows leave out to Other, so they always add up to the total", () => {
  expect(amounts("30.00", row("food", "10.00"), row("rent", "20.00"))).toEqual([["food", "10.00"], ["rent", "20.00"]]);
  expect(amounts("37.50", row("food", "30.00"))).toEqual([["food", "30.00"], ["other", "7.50"]]);
  expect(amounts("40.01", row("food", "30.00"), row("other", "10.02"))).toEqual([["food", "30.00"], ["other", "10.01"]]);
  expect(amounts("0.00")).toEqual([]);
});
