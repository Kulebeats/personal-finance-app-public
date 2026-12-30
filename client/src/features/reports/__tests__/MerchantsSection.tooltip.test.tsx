import type { ReactElement, ReactNode } from "react";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { MerchantsSection } from "../components/MerchantsSection";
import type { MerchantFilters, MerchantItem } from "../components/merchants.types";

type Row = Record<string, unknown>;
type DataKey = string | number | ((row: Row) => unknown);
type Mark = {
  data?: Row[];
  dataKey: DataKey;
  nameKey?: DataKey;
  name?: string;
  fill?: string;
  children?: ReactNode;
};
type HoverPayload = { dataKey: DataKey; name: string | number; value: number; payload: Row; color?: string };
type TooltipState = { active: boolean; payload: HoverPayload[]; label?: string | number; isAnimationActive: boolean };

vi.mock("recharts", async original => {
  const charts = await original<typeof import("recharts")>();
  const { Children, cloneElement, isValidElement, useState } = await import("react");
  const read = (row: Row, key?: DataKey) => typeof key === "function" ? key(row) : key === undefined ? undefined : row[key];
  const find = <Props,>(children: ReactNode, type: unknown) => Children.toArray(children)
    .find((child): child is ReactElement<Props> => isValidElement<Props>(child) && child.type === type);

  function HoverChart({ children, data, pie }: { children: ReactNode; data?: Row[]; pie?: boolean }) {
    const [active, setActive] = useState<number | null>(null);
    const mark = find<Mark>(children, pie ? charts.Pie : charts.Bar)?.props;
    const tooltip = find<TooltipState>(children, charts.Tooltip);
    const axis = find<{ dataKey: DataKey; allowDuplicatedCategory?: boolean }>(children, charts.XAxis)?.props;
    if (!mark || !tooltip) throw new Error("Missing chart mark or tooltip");

    const cells = Children.toArray(mark.children);
    // Recharts gives an unset Bar an empty default data list, so bars take the rows from their chart.
    const points = ((pie ? mark.data : data) ?? []).map((row, index) => {
      const cell = cells[index];
      // Recharts 2.15 sends the bar row directly. A pie entry includes the row fields, Cell props,
      // and the original row under its own payload key.
      const payload = pie ? { payload: row, ...row, ...(isValidElement<{ fill?: string }>(cell) ? cell.props : {}) } : row;
      const value = read(payload, mark.dataKey);
      if (typeof value !== "number") throw new Error("Chart coordinates must be numeric");
      const name = pie ? read(payload, mark.nameKey) ?? index : mark.name || mark.dataKey;
      return {
        entry: { dataKey: mark.dataKey, name: typeof name === "number" ? name : String(name), value, payload, color: mark.fill },
        label: pie ? undefined : read(row, axis?.dataKey),
      };
    });
    const hovered = active === null ? undefined : points[active];
    // Recharts looks up the first matching axis label when duplicate categories are disabled.
    const point = hovered && axis?.allowDuplicatedCategory === false
      ? points.find(candidate => candidate.label === hovered.label)
      : hovered;
    const label = typeof point?.label === "number" ? point.label : point?.label == null ? undefined : String(point.label);

    return <section aria-label={pie ? "Category pie" : "Merchant bars"}>
      {points.map(({ entry }, index) => (
        <button key={index} type="button" data-coordinate={entry.value}
          onMouseEnter={() => setActive(index)} onMouseLeave={() => setActive(null)}>
          Point {index + 1}
        </button>
      ))}
      {point && <div role="tooltip">{cloneElement(tooltip, {
        active: true, payload: [point.entry], label, isAnimationActive: false,
      })}</div>}
    </section>;
  }

  return {
    ...charts,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
    BarChart: (props: { data: Row[]; children: ReactNode }) => <HoverChart {...props} />,
    PieChart: ({ children }: { children: ReactNode }) => <HoverChart pie>{children}</HoverChart>,
  };
});

const noop = () => {};
const filters: MerchantFilters = {
  search: "", onSearchChange: noop, minSpend: "", onMinSpendChange: noop, maxSpend: "", onMaxSpendChange: noop,
  range: "month", onRangeChange: noop, customFrom: "", onCustomFromChange: noop, customTo: "", onCustomToChange: noop,
  categoryFilter: "all", onCategoryFilterChange: noop, categoryOptions: [], limit: 10, onLimitChange: noop,
  sort: "spend_desc", onSortChange: noop,
};

function mount(items: MerchantItem[], currency: string | null) {
  render(<MerchantsSection
    items={items}
    categoryItems={items.map(item => ({ ...item, id: `category-${item.id}` }))}
    total={{ amount: "180143985094819.87", currency: "USD" }}
    categoryTotal={{ amount: "180143985094819.87", currency: "USD" }}
    selectedMerchantId={null}
    selectedMerchantLabel={null}
    onMerchantSelect={noop}
    trendData={[]}
    isLoading={false}
    isCategoryLoading={false}
    isTrendLoading={false}
    filters={filters}
    currency={currency}
  />);
  return userEvent.setup();
}

it.each(["Merchant bars", "Category pie"])("shows the hovered exact amount and its own unit in %s", async name => {
  const user = mount([
    { id: "first", label: "Market", value: { amount: "90071992547409.93", currency: "USD" } },
    { id: "second", label: "Market", value: { amount: "90071992547409.94", currency: "USD" } },
    { id: "refund", label: "Refund", value: { amount: "-12.345", currency: "KWD" } },
  ], "ZMW");
  const chart = within(screen.getByRole("region", { name }));
  const first = chart.getByRole("button", { name: "Point 1" });
  const second = chart.getByRole("button", { name: "Point 2" });
  expect(first).toHaveAttribute("data-coordinate", second.getAttribute("data-coordinate"));

  await user.hover(first);
  expect(within(chart.getByRole("tooltip")).getByText(/^US\$90,071,992,547,409\.93$/)).toBeVisible();
  await user.hover(second);
  const secondTooltip = within(chart.getByRole("tooltip"));
  expect(secondTooltip.getByText(/^US\$90,071,992,547,409\.94$/)).toBeVisible();
  expect(secondTooltip.queryByText(/\.93$/)).not.toBeInTheDocument();
  await user.hover(chart.getByRole("button", { name: "Point 3" }));
  expect(within(chart.getByRole("tooltip")).getByText(/^-KWD\s*12\.345$/)).toBeVisible();
});

it.each(["Merchant bars", "Category pie"])("uses exact bare text when only an unrelated currency is available in %s", async name => {
  const user = mount([{ id: "legacy", label: "Legacy expense", value: "90071992547409.93" }], "ZMW");
  const chart = within(screen.getByRole("region", { name }));
  await user.hover(chart.getByRole("button", { name: "Point 1" }));
  expect(within(chart.getByRole("tooltip")).getByText("90,071,992,547,409.93")).toBeVisible();
});
