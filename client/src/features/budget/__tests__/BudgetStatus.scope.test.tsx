import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import BudgetStatusWidget from "@/components/dashboard/BudgetStatusWidget";

const apiCall = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ apiCall }));
vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { currency: "USD", theme: "light", numberFormat: "US" } }),
}));

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const rows = [
  { id: "flex", isFlexBucket: true, amount: zmw("400.00"), spent: zmw("117.50") },
  { id: "legacy-group", categoryGroupId: "fixed", amount: zmw("500.00"), spent: zmw("120.00") },
  { id: "custom-category", categoryId: "parts", amount: zmw("100.00"), spent: zmw("75.00") },
];

it.each([
  ["flex", "K117.50", "K400.00"],
  ["category", "K195.00", "K600.00"],
] as const)("uses disjoint %s progress from the seeded budget caller", async (budgetSystem, spent, budget) => {
  apiCall.mockReset().mockImplementation(async (path: string) => {
    if (path.startsWith("/budgets/progress?")) return { success: true, data: rows, meta: { unavailableBudgets: [] } };
    if (path === "/budgets/settings") return { success: true, data: { budgetSystem, defaultApplyScope: "this_month" } };
    throw new Error("Unexpected synthetic endpoint");
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={queryClient}><SettingsProvider><BudgetStatusWidget /></SettingsProvider></QueryClientProvider>);
  expect(await screen.findByText(spent, { exact: true })).toBeVisible();
  expect(screen.getByText(budget, { exact: true })).toBeVisible();
  expect(screen.queryByText("K312.50", { exact: true })).not.toBeInTheDocument();
  expect(screen.queryByText("K1,000.00", { exact: true })).not.toBeInTheDocument();
  expect(apiCall).toHaveBeenCalledWith("/budgets/settings");
});

describe("Budget Status exact category amounts", () => {
  type Carry = { amount: string; currency: string };
  const category = (id: string, amount: string, spent: string, rolloverIn?: Carry) => ({
    id, categoryId: `category-${id}`, isFlexBucket: false, amount: zmw(amount), spent: zmw(spent),
    ...(rolloverIn === undefined ? {} : { rolloverIn }),
  });
  const largeRows = Array.from({ length: 10 }, (_, index) => category(String(index), "9000000000000.00", "9000000000000.00"));
  const smallRow = category("small", "0.01", "0.02");
  let dispose: (() => void) | undefined;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-10-17T12:00:00Z"));
  });

  afterEach(() => {
    dispose?.();
    dispose = undefined;
    vi.useRealTimers();
  });

  function showProgress(data: ReturnType<typeof category>[]) {
    apiCall.mockReset().mockImplementation(async (path: string) => {
      if (path.startsWith("/budgets/progress?")) return { success: true, data, meta: { unavailableBudgets: [] } };
      throw new Error(`Unexpected category-only endpoint ${path}`);
    });
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = render(<QueryClientProvider client={queryClient}><SettingsProvider><BudgetStatusWidget /></SettingsProvider></QueryClientProvider>);
    dispose = () => { view.unmount(); queryClient.clear(); };
  }

  function expectProgressOnly() {
    expect(apiCall.mock.calls.map(([path]) => path)).toEqual([expect.stringMatching(/^\/budgets\/progress\?/)]);
  }

  it("shows both exact totals and treats a one-cent overrun as over budget", async () => {
    showProgress([...largeRows, smallRow]);
    expect(await screen.findByText("K90,000,000,000,000.02")).toBeVisible();
    expect(screen.getByText("K90,000,000,000,000.01")).toBeVisible();
    expect(screen.getByText("You are over budget.")).toBeVisible();
    expect(screen.queryByText("You have almost used your budget.")).not.toBeInTheDocument();
    expectProgressOnly();
  });

  it.each([
    { problem: "foreign currency", carry: { amount: "10.00", currency: "USD" } },
    { problem: "a malformed amount", carry: zmw("12x") },
  ])("withholds progress when a carry has $problem", async ({ carry }) => {
    showProgress([category("grocery", "120.00", "42.00", carry)]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Budget status unavailable");
    expect(screen.queryByText(/You've spent/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/carried over/i)).not.toBeInTheDocument();
    expectProgressOnly();
  });

  it("shows the exact aggregate carry and includes each carried cent in the limit", async () => {
    showProgress([
      ...largeRows.map(row => ({ ...row, rolloverIn: zmw("9000000000000.00") })),
      { ...smallRow, rolloverIn: zmw("0.03") },
    ]);
    expect(await screen.findByText("Includes K90,000,000,000,000.03 carried over")).toBeVisible();
    expect(screen.getByText("K180,000,000,000,000.04")).toBeVisible();
    expect(screen.getByText("K90,000,000,000,000.02")).toBeVisible();
    expectProgressOnly();
  });
});
