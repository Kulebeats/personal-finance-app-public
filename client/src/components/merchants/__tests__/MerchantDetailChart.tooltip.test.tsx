import { fireEvent, render, screen, within } from "@testing-library/react";
import type { ReactElement, ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { MerchantDetailChart } from "../detail/MerchantDetailChart";

vi.mock("recharts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("recharts")>();
  const { cloneElement, createContext, useContext, useState } = await import("react");

  type ChartRow = { x: string; Spend: number | null };
  type TooltipProps = {
    active: boolean;
    label: string;
    payload: { dataKey: string; name: string; value: number; payload: ChartRow }[];
  };
  const HoveredRow = createContext<ChartRow | undefined>(undefined);

  return {
    ...actual,
    ResponsiveContainer: ({ children }: { children: ReactNode }) => children,
    LineChart: ({ data, children }: { data: ChartRow[]; children: ReactNode }) => {
      const [hovered, setHovered] = useState<number>();
      return (
        <HoveredRow.Provider value={hovered === undefined ? undefined : data[hovered]}>
          {data.map((row, index) => (
            <button key={row.x} type="button" onMouseEnter={() => setHovered(index)}>
              {row.x}
            </button>
          ))}
          {children}
        </HoveredRow.Provider>
      );
    },
    Tooltip: ({ content }: { content: ReactElement<TooltipProps> }) => {
      const row = useContext(HoveredRow);
      if (!row || row.Spend === null) return null;

      return (
        <div role="tooltip">
          {cloneElement(content, {
            active: true,
            label: row.x,
            payload: [{ name: "Spend", dataKey: "Spend", value: row.Spend, payload: row }],
          })}
        </div>
      );
    },
    Line: () => null,
    XAxis: () => null,
    YAxis: () => null,
    CartesianGrid: () => null,
  };
});

function expectHoveredAmount(period: string, amount: string) {
  fireEvent.mouseEnter(screen.getByRole("button", { name: period }));
  const tooltip = within(screen.getByRole("tooltip"));
  expect(tooltip.getByText(period)).toBeVisible();
  expect(tooltip.getByText(amount, { normalizer: (text) => text })).toBeVisible();
}

describe("MerchantDetailChart tooltip", () => {
  it("formats each hovered point's exact signed amount and own currency", () => {
    const usd = new Intl.NumberFormat("en-ZM", { style: "currency", currency: "USD" });
    const eur = new Intl.NumberFormat("en-ZM", { style: "currency", currency: "EUR" });
    const exactUsd = (whole: string) => usd.formatToParts(BigInt(whole))
      .map((part) => part.type === "fraction" ? "93" : part.value)
      .join("");

    render(<MerchantDetailChart trend={[
      { period: "2025-09", total: { amount: "19.25", currency: "USD" } },
      { period: "2025-10", total: { amount: "90071992547409.93", currency: "USD" } },
      { period: "2025-11", total: { amount: "-90071992547409.93", currency: "USD" } },
      { period: "2025-12", total: { amount: "25.80", currency: "EUR" } },
    ]} />);

    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    expectHoveredAmount("2025-09", usd.format(19.25));
    expectHoveredAmount("2025-10", exactUsd("90071992547409"));
    expectHoveredAmount("2025-11", exactUsd("-90071992547409"));
    expectHoveredAmount("2025-12", eur.format(25.8));
  });

  it("shows bare amounts when no unit is known and does not plot missing amounts as zero", () => {
    render(<MerchantDetailChart trend={[
      { period: "2025-05", total: { amount: "19.25", currency: "USD" } },
      { period: "2025-06", total: 0 },
      { period: "2025-07", total: "150" },
      { period: "2025-08", total: { amount: "90071992547409.93", currency: null } },
      { period: "2025-09", total: { amount: "-10.25", currency: "" } },
      { period: "2025-10", total: null },
      { period: "2025-11", total: { amount: "missing", currency: "USD" } },
    ]} />);

    expectHoveredAmount("2025-06", "0.00");
    expectHoveredAmount("2025-07", "150.00");
    expectHoveredAmount("2025-08", "90,071,992,547,409.93");
    expectHoveredAmount("2025-09", "-10.25");
    fireEvent.mouseEnter(screen.getByRole("button", { name: "2025-10" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    fireEvent.mouseEnter(screen.getByRole("button", { name: "2025-11" }));
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
  });
});
