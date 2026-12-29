import { describe, expect, it } from "vitest";
import { debtPayoffCalculator } from "../DebtPayoffCalculator";

const TODAY = "2026-01-31";
const debt = (id: string, balance: number, rate: number, minPayment: number) => ({ id, balance, rate, minPayment });

describe("calculatePayoff", () => {
  it.each([
    { payments: 1, payoffDate: "2026-02-28" },
    { payments: 2, payoffDate: "2026-03-31" },
    { payments: 25, payoffDate: "2028-02-29" },
  ])("dates $payments monthly payment(s) from 31 January without skipping a month", ({ payments, payoffDate }) => {
    const plan = debtPayoffCalculator.calculatePayoff(100 * payments, 0, 100, 0, TODAY);
    expect(plan).toMatchObject({ monthsToPayoff: payments, payoffDate });
  });

  it("gives no date when the payment never covers the interest", () => {
    expect(debtPayoffCalculator.calculatePayoff(1000, 120, 50, 0, TODAY)).toMatchObject({ monthsToPayoff: null, payoffDate: null });
  });

  it("counts only what is still owed in the last payment", () => {
    const plan = debtPayoffCalculator.calculatePayoff(150, 0, 100, 0, TODAY);
    expect(plan).toMatchObject({ totalPayment: 150, totalInterest: 0, schedule: [
      { month: 1, principal: 100, balance: 50 },
      { month: 2, principal: 50, balance: 0 },
    ] });

    // 12% a year is 1% a month: 1.00 on 100, then 0.41 on the 41 left.
    expect(debtPayoffCalculator.calculatePayoff(100, 12, 60, 0, TODAY)).toMatchObject({ totalInterest: 1.41, totalPayment: 101.41 });
  });

  it("caps a one-time payment at the balance", () => {
    expect(debtPayoffCalculator.calculatePayoff(150, 12, 100, 500, TODAY))
      .toMatchObject({ totalPayment: 150, totalInterest: 0, monthsToPayoff: 0, payoffDate: TODAY, schedule: [] });
  });
});

describe("calculateScenarios", () => {
  const compare = (minimumPayment: number) => debtPayoffCalculator.calculateScenarios({
    balance: 1000, apr: 24, minimumPayment, currentPayment: 200, today: TODAY,
  });

  it("compares interest with the minimum plan", () => {
    const { minimum, current } = compare(100);
    expect(minimum.interestSavedVsMinimum).toBe(0);
    expect(current.interestSavedVsMinimum).toBeCloseTo(minimum.totalInterest - current.totalInterest, 2);
    expect(current.interestSavedVsMinimum).toBeGreaterThan(0);
  });

  it("states no saving when the minimum payment never clears the debt", () => {
    const { minimum, current } = compare(20); // exactly the first month's interest
    expect(minimum).toMatchObject({ payoffDate: null, interestSavedVsMinimum: null });
    expect(current.payoffDate).not.toBeNull();
    expect(current.interestSavedVsMinimum).toBeNull();
  });
});

describe("debt strategies", () => {
  it("moves a payment to the next debt only once the first is cleared", () => {
    // Three months of 100 each clear the small debt; the large one then has 700 left at 200 a month.
    const debts = [debt("large", 1000, 0, 100), debt("small", 300, 0, 100)];

    expect(debtPayoffCalculator.calculateSnowball(debts, TODAY)).toEqual([
      { debtId: "small", payoffOrder: 1, payoffDate: "2026-04-30" },
      { debtId: "large", payoffOrder: 2, payoffDate: "2026-08-31" },
    ]);
  });

  it("uses what is left of a final payment in the same month", () => {
    // Month three: 50 clears the small debt and its other 50 leaves the large one at 600.
    const debts = [debt("small", 250, 0, 100), debt("large", 950, 0, 100)];

    expect(debtPayoffCalculator.calculateSnowball(debts, TODAY).map(({ payoffDate }) => payoffDate))
      .toEqual(["2026-04-30", "2026-07-31"]);
  });

  it("clears a debt whose own payment is below its interest once others free money for it", () => {
    const debts = [debt("growing", 1000, 24, 10), debt("small", 200, 0, 200)];

    expect(debtPayoffCalculator.calculateSnowball(debts, TODAY)[1].payoffDate).not.toBeNull();
    expect(debtPayoffCalculator.calculateSnowball([debts[0]], TODAY)[0].payoffDate).toBeNull();
  });

  it("orders avalanche by rate and matches a single debt's own plan", () => {
    const debts = [debt("cheap", 500, 5, 60), debt("costly", 2000, 24, 150)];
    const [first, second] = debtPayoffCalculator.calculateAvalanche(debts, TODAY);

    expect([first.debtId, second.debtId]).toEqual(["costly", "cheap"]);
    const alone = debtPayoffCalculator.calculatePayoff(2000, 24, 150, 0, TODAY);
    expect(debtPayoffCalculator.calculateAvalanche([debts[1]], TODAY)[0].payoffDate).toBe(alone.payoffDate);
  });
});
