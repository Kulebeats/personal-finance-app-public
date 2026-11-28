/**
 * @vitest-environment jsdom
 *
 * NEW-37 / R18.2: the Budget header's view (Budget / Forecast) and timeframe
 * (Monthly / Yearly) toggles expose which one is on (aria-pressed), not only a
 * background colour, so the control inventory and a screen reader can see it.
 */
import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { BudgetPageHeader } from "../BudgetPageHeader";

function renderHeader(viewMode: "budget" | "forecast", timeframe: "monthly" | "yearly") {
  render(
    <BudgetPageHeader
      headerLabel="November 2026"
      viewMode={viewMode}
      setViewMode={vi.fn()}
      timeframe={timeframe}
      setTimeframe={vi.fn()}
      onShiftMonth={vi.fn()}
      onResetToToday={vi.fn()}
      onOpenSettings={vi.fn()}
      isMobile={false}
    />,
  );
}

const pressed = (name: string) => screen.getByRole("button", { name }).getAttribute("aria-pressed");

describe("BudgetPageHeader toggles", () => {
  it("marks the budget view and the monthly timeframe as pressed by default", () => {
    renderHeader("budget", "monthly");
    expect([pressed("Budget"), pressed("Forecast"), pressed("Monthly"), pressed("Yearly")])
      .toEqual(["true", "false", "true", "false"]);
  });

  it("moves the pressed state with the forecast view and the yearly timeframe", () => {
    renderHeader("forecast", "yearly");
    expect([pressed("Budget"), pressed("Forecast"), pressed("Monthly"), pressed("Yearly")])
      .toEqual(["false", "true", "false", "true"]);
  });
});
