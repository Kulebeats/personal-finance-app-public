import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SettingsProvider } from "@/contexts/SettingsContext";
import { normalizeGoal, type GoalWire } from "@/features/goals/goalMoney";
import type { Goal } from "@/hooks/useGoals";
import {
  getCalendarTimeZone, householdCalendarToday, setCalendarTimeZone, setHouseholdCalendarTimeZone,
} from "@/lib/calendarZone";
import { ContributionsSection } from "../components/ContributionsSection";

vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { currency: "USD", theme: "light", numberFormat: "US" } }),
}));

const instant = "2026-03-15T12:00:00.000Z";
const householdZone = "Africa/Lusaka";
const wireGoal: GoalWire = {
  id: "budget-calendar-savings",
  householdId: "budget-calendar-household",
  name: "Emergency savings",
  type: "save_up",
  status: "on_track",
  progressAvailability: "available",
  currency: "ZMW",
  targetAmount: { amount: "700.00", currency: "ZMW" },
  currentAmount: { amount: "100.00", currency: "ZMW" },
  monthlyProjection: null,
  originalBalance: null,
  minimumPayment: null,
  monthlyPayment: null,
  oneTimePayment: null,
  startDate: "2026-03-01",
  targetDate: "2026-04-01",
  isCompleted: false,
  isArchived: false,
  createdAt: "2026-03-01T12:00:00.000Z",
  updatedAt: "2026-03-01T12:00:00.000Z",
};

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(instant));
  setHouseholdCalendarTimeZone(householdZone);
  await Promise.resolve(); // Calendar subscribers are notified in a microtask.
});

afterEach(async () => {
  cleanup();
  setHouseholdCalendarTimeZone(null);
  setCalendarTimeZone(null);
  vi.useRealTimers();
  await Promise.resolve();
});

function mountContribution(goal: Goal) {
  render(
    <SettingsProvider>
      <ContributionsSection goals={[goal]} />
    </SettingsProvider>,
  );

  // The component presents its four columns as a CSS grid without row/cell roles.
  const row = screen.getByText(goal.name, { exact: true }).closest(".grid");
  if (!row || row.children.length !== 4) {
    throw new Error("Expected four columns in the mounted Budget contribution row");
  }
  const [monthly, month, remaining] = Array.from(row.children).slice(1).map(
    (cell) => cell.textContent?.trim() ?? "",
  );
  return { monthly, month, remaining };
}

it("renders an April 1 budget goal in April and records its monthly amount", () => {
  const goal = normalizeGoal(wireGoal);
  const { monthly, month, remaining } = mountContribution(goal);
  const householdToday = householdCalendarToday();
  const effectiveZone = getCalendarTimeZone();

  expect(householdToday).toBe("2026-03-15");
  expect(effectiveZone).toBe(householdZone);
  expect(screen.getByText("K100.00 of K700.00")).toBeVisible();
  expect(remaining).toBe("K600.00");

  expect(month, "NEW15_BUDGET_APRIL_FIRST_MONTH").toBe("Apr 2026");
  expect(monthly).toBe("K300.00");
});

it("renders the mid-month April control with available progress", () => {
  const { monthly, month, remaining } = mountContribution(
    normalizeGoal({ ...wireGoal, targetDate: "2026-04-15" }),
  );

  expect(screen.getByText("K100.00 of K700.00")).toBeVisible();
  expect(month).toBe("Apr 2026");
  expect(monthly).toBe("K300.00");
  expect(remaining).toBe("K600.00");
});

it("keeps the visible target and date but no contribution amounts for unavailable progress", () => {
  const { monthly, month, remaining } = mountContribution(normalizeGoal({
    ...wireGoal,
    targetDate: "2026-04-15",
    currentAmount: null,
    progressAvailability: "unavailable",
    status: null,
  }));

  expect(screen.getByText("Progress unavailable · Target: K700.00")).toBeVisible();
  expect(screen.queryByText(/ of K700\.00$/)).not.toBeInTheDocument();
  expect(month).toBe("Apr 2026");
  expect(monthly).toBe("—");
  expect(remaining).toBe("—");
});
