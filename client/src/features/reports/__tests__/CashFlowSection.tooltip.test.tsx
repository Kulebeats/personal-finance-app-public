import type { ComponentProps } from "react";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { CashFlowSection } from "../components/CashFlowSection";

vi.mock("@nivo/sankey", async importOriginal => {
  const nivo = await importOriginal<typeof import("@nivo/sankey")>();
  return {
    ...nivo,
    ResponsiveSankey: (props: Omit<ComponentProps<typeof nivo.Sankey>, "width" | "height">) => (
      <nivo.Sankey {...props} width={600} height={400} animate={false} />
    ),
  };
});

type SectionProps = ComponentProps<typeof CashFlowSection>;
type Graph = NonNullable<SectionProps["data"]>["sankey"];
type Allocation = { target: Graph["nodes"][number]; value: Graph["links"][number]["value"] };

const income = {
  id: "synthetic:income", label: "Income", nodeColor: "#4CAF50", entityType: "synthetic", entityId: "income",
} as const;
const housingId = "11111111-1111-4111-8111-111111111111";
const groceriesId = "22222222-2222-4222-8222-222222222222";
const housing = {
  id: `categoryGroup:${housingId}`, label: "Housing", nodeColor: "#607D8B", entityType: "categoryGroup", entityId: housingId,
} as const;
const groceries = {
  id: `categoryGroup:${groceriesId}`, label: "Groceries", nodeColor: "#9E9E9E", entityType: "categoryGroup", entityId: groceriesId,
} as const;

function mount(allocations: Allocation[]) {
  const onNodeClick = vi.fn<NonNullable<SectionProps["onNodeClick"]>>();
  const graph: Graph = {
    nodes: [income, ...allocations.map(({ target }) => target)],
    links: allocations.map(({ target, value }) => ({ source: income.id, target: target.id, value })),
  };
  render(<CashFlowSection data={{ sankey: graph }} isLoading={false} onNodeClick={onNodeClick} />);
  const svg = screen.getByRole("img", { name: "Cash flow sankey diagram" }).querySelector("svg");
  if (!svg) throw new Error("The Nivo Sankey SVG was not rendered");
  const paths = Array.from(svg.querySelectorAll<SVGPathElement>("path[d]"));
  expect(paths).toHaveLength(allocations.length);
  return { svg, paths, onNodeClick };
}

async function hoverLink(svg: SVGSVGElement, path: SVGPathElement) {
  fireEvent.mouseEnter(path, { clientX: 220, clientY: 160 });
  return waitFor(() => {
    // Nivo renders its HTML tooltip beside the SVG. The SVG labels are outside this scope.
    const tooltip = svg.nextElementSibling;
    if (!(tooltip instanceof HTMLElement)) throw new Error("The hovered link did not open a tooltip");
    expect(tooltip).toBeVisible();
    return tooltip;
  });
}

function expectAllocation(tooltip: HTMLElement, targetLabel: string, amount: string) {
  expect.soft(tooltip).toHaveTextContent(income.label);
  expect.soft(tooltip).toHaveTextContent(targetLabel);
  const content = tooltip.textContent ?? "";
  expect.soft(content.indexOf(income.label)).toBeLessThan(content.indexOf(targetLabel));
  expect.soft(within(tooltip).queryByText(amount, { exact: true }), `${income.label} to ${targetLabel}: ${amount}`)
    .toBeVisible();
}

it("shows the exact original cents on two rendered links with the same numeric value", async () => {
  const lower = "90071992547409.93";
  const higher = "90071992547409.94";
  const { svg, paths, onNodeClick } = mount([
    { target: housing, value: { amount: lower, currency: "USD" } },
    { target: groceries, value: { amount: higher, currency: "USD" } },
  ]);

  const expected = new Map<string, { label: string; amount: string }>([
    [housing.id, { label: housing.label, amount: "US$90,071,992,547,409.93" }],
    [groceries.id, { label: groceries.label, amount: "US$90,071,992,547,409.94" }],
  ]);
  const targets: string[] = [];
  expect(Number(lower)).toBe(Number(higher));
  for (const path of paths) {
    fireEvent.click(path);
    // The real Nivo callback tells us the path's endpoints independently of its tooltip or paint order.
    const link = onNodeClick.mock.lastCall?.[0];
    if (!link || !("source" in link)) throw new Error("The SVG path did not emit a link click");
    const entry = expected.get(link.target.id);
    if (!entry) throw new Error("The SVG path emitted an unexpected link target");
    targets.push(link.target.id);
    expect.soft(link.source).toMatchObject({ id: income.id, label: income.label });
    expect.soft(link.target.label).toBe(entry.label);
    expect.soft(link.value).toBe(Number(lower));

    expectAllocation(await hoverLink(svg, path), entry.label, entry.amount);
    fireEvent.mouseLeave(path);
    expect(svg.nextElementSibling).toBeNull();
  }
  expect(targets.sort()).toEqual([...expected.keys()].sort());

  onNodeClick.mockClear();
  const nodes = Array.from(svg.querySelectorAll("g > rect"));
  expect(nodes).toHaveLength(3);
  for (const node of nodes) fireEvent.click(node);
  expect(onNodeClick.mock.calls.map(([datum]) => datum)).toEqual(expect.arrayContaining([
    expect.objectContaining({ id: housing.id, label: housing.label, entityType: "categoryGroup", entityId: housingId }),
  ]));
});

it.each([
  { currencyCase: "legacy amount with no currency", value: "90071992547409.93", text: "90,071,992,547,409.93" },
  { currencyCase: "Kuwaiti dinar", value: { amount: "12.345", currency: "KWD" }, text: "KWD 12.345" },
])("formats a link using $currencyCase", async ({ value, text }) => {
  const { svg, paths } = mount([{ target: housing, value }]);
  const [path] = paths;
  expectAllocation(await hoverLink(svg, path), housing.label, text);
});
