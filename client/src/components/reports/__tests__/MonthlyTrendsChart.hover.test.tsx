/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { cloneElement, type ReactElement } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { MonthlyTrendsChart } from "../MonthlyTrendsChart";

// Only the measured size is supplied; Recharts itself finds the hovered month.
vi.mock("recharts", async original => ({
  ...await original<typeof import("recharts")>(),
  ResponsiveContainer: ({ children }: { children: ReactElement<{ width: number; height: number }> }) =>
    cloneElement(children, { width: 600, height: 340 }),
}));

const kwacha = (amount: string) => ({ amount, currency: "ZMW" });
const buckets = [
  { label: "Jan", periodStart: "2026-01-01", income: kwacha("10.01"), expenses: kwacha("5.02"), savings: null },
  { label: "Feb", periodStart: "2026-02-01", income: kwacha("20.03"), expenses: kwacha("6.04"), savings: kwacha("2.05") },
];

afterEach(cleanup);

it.each(["bar", "line", "area"] as const)("opens the hovered month's amounts on the real %s chart", chartType => {
  const { container } = render(
    <MonthlyTrendsChart chartType={chartType} buckets={buckets} formatCurrency={(amount, currency) => `${currency} ${amount}`} />,
  );
  const plot = container.querySelector(".recharts-wrapper");
  if (!plot) throw new Error("Expected the chart to draw");
  const january = { clientX: 150, clientY: 100 };
  fireEvent.mouseEnter(plot, january);
  fireEvent.mouseMove(plot, january);

  expect(container.querySelector(".recharts-tooltip-wrapper")).toHaveTextContent("Jan");
  expect(screen.getByText("Net Savings", { exact: true })).toBeVisible();
  expect(screen.getByText("ZMW 10.01")).toBeVisible();
  expect(screen.getByText("ZMW 5.02")).toBeVisible();
  expect(screen.getByText("Amount unavailable")).toBeVisible();
});
