/**
 * Recurring Components Unit Tests
 */

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, within } from "@testing-library/react";
import { RecurringCalendar } from "../components/RecurringCalendar";
import { RecurringList } from "../components/RecurringList";
import { RecurringSummary } from "../components/RecurringSummary";
import type { CalendarItem } from "../types";
import type { RecurringTransaction } from "@/hooks/useRecurring";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";

vi.mock("@/lib/money", async importOriginal => ({
  ...await importOriginal<typeof import("@/lib/money")>(),
  // The summary uses this label in its existing assertions. List rows use the real amount helpers.
  formatCurrency: (val: { amount: string; currency: string }) =>
    `${val.currency} ${val.amount}`,
  sumMoneyDto: () => ({ amount: "0.00", currency: "USD" }),
  zeroMoneyDto: () => ({ amount: "0.00", currency: "USD" }),
}));

const createMockTransaction = (
  overrides: Partial<RecurringTransaction> = {},
): RecurringTransaction => ({
  id: "rec-1",
  name: "Netflix",
  amount: { amount: "15.99", currency: "USD" },
  frequency: "monthly",
  type: "expense",
  nextDueDate: "2026-12-01",
  isPaused: false,
  isActive: true,
  categoryId: "cat-1",
  householdId: "h-1",
  accountId: "acc-1",
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
  ...overrides,
});

const createMockCalendarItem = (
  overrides: Partial<CalendarItem> = {},
): CalendarItem => ({
  id: "rec-1",
  day: 15,
  name: "Netflix",
  amount: { amount: "15.99", currency: "USD" },
  status: "upcoming",
  isPaused: false,
  raw: createMockTransaction(),
  ...overrides,
});

describe("RecurringCalendar", () => {
  const defaultProps = {
    calendarItems: [createMockCalendarItem({ day: 15 })],
    daysInMonth: 30,
    firstDayOfMonth: 0, // Sunday
    today: 10,
    isCurrentMonth: true,
    onItemClick: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders day headers", () => {
    render(<RecurringCalendar {...defaultProps} />);
    expect(screen.getByText("Sun")).toBeInTheDocument();
    expect(screen.getByText("Mon")).toBeInTheDocument();
    expect(screen.getByText("Tue")).toBeInTheDocument();
    expect(screen.getByText("Wed")).toBeInTheDocument();
    expect(screen.getByText("Thu")).toBeInTheDocument();
    expect(screen.getByText("Fri")).toBeInTheDocument();
    expect(screen.getByText("Sat")).toBeInTheDocument();
  });

  it("renders all days of the month", () => {
    render(<RecurringCalendar {...defaultProps} />);
    for (let i = 1; i <= 30; i++) {
      expect(screen.getByText(String(i))).toBeInTheDocument();
    }
  });

  it("highlights today", () => {
    render(<RecurringCalendar {...defaultProps} />);
    const todayCell = screen.getByText("10").closest("div[class*='border']");
    expect(todayCell).toHaveClass("bg-primary/5");
  });

  it("renders calendar items on correct day", () => {
    render(<RecurringCalendar {...defaultProps} />);
    expect(screen.getByText("Netflix")).toBeInTheDocument();
  });

  it("calls onItemClick when item is clicked", () => {
    const onItemClick = vi.fn();
    render(<RecurringCalendar {...defaultProps} onItemClick={onItemClick} />);

    fireEvent.click(screen.getByText("Netflix"));
    expect(onItemClick).toHaveBeenCalledWith(defaultProps.calendarItems[0].raw);
  });

  it("shows paused items with reduced opacity", () => {
    const pausedItem = createMockCalendarItem({ isPaused: true });
    render(
      <RecurringCalendar {...defaultProps} calendarItems={[pausedItem]} />,
    );

    // The opacity is on the button element, not the container div
    const buttonElement = screen.getByText("Netflix").closest("button");
    expect(buttonElement).toHaveClass("opacity-60");
  });
});

describe("RecurringList", () => {
  const defaultTransaction = createMockTransaction();
  const defaultProps = {
    items: [defaultTransaction],
    currency: "USD",
    onPauseToggle: vi.fn(),
    onEdit: vi.fn(),
    onDelete: vi.fn(),
    onSkip: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders list headers", () => {
    render(<RecurringList {...defaultProps} />);
    expect(screen.getByText("Day")).toBeInTheDocument();
    expect(screen.getByText("Merchant")).toBeInTheDocument();
    expect(screen.getByText("Frequency")).toBeInTheDocument();
    expect(screen.getByText("Amount")).toBeInTheDocument();
  });

  it("renders transaction name", () => {
    render(<RecurringList {...defaultProps} />);
    expect(screen.getByText("Netflix")).toBeInTheDocument();
  });

  it("renders transaction type", () => {
    render(<RecurringList {...defaultProps} />);
    expect(screen.getByText("expense")).toBeInTheDocument();
  });

  it("renders frequency label", () => {
    render(<RecurringList {...defaultProps} />);
    expect(screen.getByText("Monthly")).toBeInTheDocument();
  });

  it("shows paused badge for paused items", () => {
    const pausedItem = createMockTransaction({ isPaused: true });
    render(<RecurringList {...defaultProps} items={[pausedItem]} />);
    expect(screen.getByText("Paused")).toBeInTheDocument();
  });

  it("shows income in green", () => {
    const incomeItem = createMockTransaction({ type: "income" });
    render(<RecurringList {...defaultProps} items={[incomeItem]} />);

    const amountElement = screen.getByText(/\+\$15\.99/);
    expect(amountElement).toHaveClass("text-chart-income");
  });

  it("sorts items by due date", () => {
    const item1 = createMockTransaction({
      id: "r1",
      name: "Late Bill",
      nextDueDate: "2024-01-25",
    });
    const item2 = createMockTransaction({
      id: "r2",
      name: "Early Bill",
      nextDueDate: "2024-01-05",
    });

    render(<RecurringList {...defaultProps} items={[item1, item2]} />);

    const names = screen.getAllByText(/Bill/);
    expect(names[0]).toHaveTextContent("Early Bill");
    expect(names[1]).toHaveTextContent("Late Bill");
  });

  it.each(["America/New_York", "Asia/Tokyo"])("uses household midnight and wire days with a %s browser", browserZone => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const localDay = new Intl.DateTimeFormat("en-US", { day: "numeric", timeZone: browserZone });
    const getDate = vi.spyOn(Date.prototype, "getDate").mockImplementation(function (this: Date) {
      return Number(localDay.format(this));
    });
    setHouseholdCalendarTimeZone("Africa/Lusaka");
    setCalendarTimeZone(browserZone);
    vi.setSystemTime(new Date("2026-11-30T21:59:59.999Z"));
    const items = [
      createMockTransaction({ id: "last", name: "Previous bill", nextDueDate: "2026-11-30" }),
      createMockTransaction({ id: "next", name: "Next bill", nextDueDate: "2026-12-02" }),
      createMockTransaction({ id: "paused", name: "Paused bill", nextDueDate: "2026-11-29", isPaused: true }),
      createMockTransaction({ id: "first", name: "First bill", nextDueDate: "2026-12-01" }),
    ];
    const list = render(<RecurringList {...defaultProps} items={items} />);
    try {
      const rows = () => screen.getAllByTestId("recurring-rule-row");
      expect(within(rows()[0]).getByText("First bill")).toBeInTheDocument();
      expect(within(rows()[0]).getByText("1", { exact: true })).toBeInTheDocument();
      expect(within(rows()[1]).getByText("Next bill")).toBeInTheDocument();
      expect(within(rows()[2]).getByText("Paused")).toBeInTheDocument();
      expect(within(rows()[2]).queryByText("Overdue")).not.toBeInTheDocument();
      expect(within(rows()[3]).getByText("Due Today")).toBeInTheDocument();

      vi.setSystemTime(new Date("2026-11-30T22:00:00Z"));
      list.rerender(<RecurringList {...defaultProps} items={items} />);
      expect(within(rows()[0]).getByText("Due Today")).toBeInTheDocument();
      expect(within(rows()[1]).queryByText("Due Today")).not.toBeInTheDocument();
      expect(within(rows()[3]).getByText("Overdue")).toBeInTheDocument();
    } finally {
      list.unmount();
      getDate.mockRestore();
      vi.useRealTimers();
      setCalendarTimeZone(null);
      setHouseholdCalendarTimeZone(null);
    }
  });

  it("displays each proven amount in its native unit and keeps an unknown unit unlabeled", () => {
    const items = [
      createMockTransaction({ id: "usd", name: "USD Income", type: "income" }),
      createMockTransaction({ id: "zmw", name: "ZMW Bill", amount: { amount: "23.50", currency: "ZMW" } }),
      createMockTransaction({
        id: "unknown",
        name: "Unrecorded unit",
        // The recurring wire response allows an unknown currency while MoneyDto still types it as a string.
        amount: { amount: "41.25", currency: null } as unknown as RecurringTransaction["amount"],
      }),
    ];
    render(<RecurringList {...defaultProps} currency="ZMW" items={items} />);
    const amounts = screen.getAllByTestId("recurring-rule-amount");
    expect(amounts[0]).toHaveTextContent(/^\+\$15\.99$/);
    expect(amounts[1]).toHaveTextContent(/^-K23\.50$/);
    expect(amounts[2]).toHaveTextContent(/^-41\.25$/);
  });
});

describe("RecurringSummary", () => {
  const defaultProps = {
    totalRecurring: { amount: "5000.00", currency: "USD" },
    billsTotal: { amount: "3500.00", currency: "USD" },
    incomeTotal: { amount: "1500.00", currency: "USD" },
    monthName: "January 2024",
    currency: "USD",
    upcomingBills: [createMockTransaction()],
    recurringCount: 10,
    onViewAll: vi.fn(),
  };

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("renders total recurring amount", () => {
    render(<RecurringSummary {...defaultProps} />);
    expect(screen.getByText("USD 5000.00")).toBeInTheDocument();
  });

  it("renders month name", () => {
    render(<RecurringSummary {...defaultProps} />);
    expect(screen.getByText(/January 2024/)).toBeInTheDocument();
  });

  it("renders bills total", () => {
    render(<RecurringSummary {...defaultProps} />);
    expect(screen.getByText("USD 3500.00")).toBeInTheDocument();
  });

  it("renders income total in green", () => {
    render(<RecurringSummary {...defaultProps} />);
    const incomeElement = screen.getByText("USD 1500.00");
    expect(incomeElement).toHaveClass("text-chart-income");
  });

  it("renders upcoming bills section", () => {
    render(<RecurringSummary {...defaultProps} />);
    expect(screen.getByText("Upcoming Bills")).toBeInTheDocument();
  });

  it("renders upcoming bill items", () => {
    render(<RecurringSummary {...defaultProps} />);
    expect(screen.getByText("Netflix")).toBeInTheDocument();
  });

  it("calls onViewAll when View All is clicked", () => {
    const onViewAll = vi.fn();
    render(<RecurringSummary {...defaultProps} onViewAll={onViewAll} />);

    fireEvent.click(screen.getByText("View All"));
    expect(onViewAll).toHaveBeenCalled();
  });

  it("shows recurring count in status card", () => {
    render(<RecurringSummary {...defaultProps} />);
    expect(screen.getByText(/10 recurring/)).toBeInTheDocument();
  });

  it("shows empty state when no upcoming bills", () => {
    render(<RecurringSummary {...defaultProps} upcomingBills={[]} />);
    expect(screen.getByText("No upcoming bills")).toBeInTheDocument();
  });
});
