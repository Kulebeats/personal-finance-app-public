/** @vitest-environment jsdom */
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { SettingsProvider, useSettings } from "@/contexts/SettingsContext";
import type { GrzBond, GrzBondPayment } from "@/hooks/useGrzSecurities";
import type { DisplaySettings } from "@/hooks/use-settings";
import { setCalendarTimeZone } from "@/lib/calendarZone";
import { protectedFetch } from "@/lib/protected-fetch";
import { createDataQueryClient } from "@/lib/queryClient";
import { BondLadder } from "../BondLadder";

vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: vi.fn() }));

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const paidCoupon: GrzBondPayment = {
  id: "00000000-0000-4000-8000-000000000011",
  paymentDate: "2026-11-10",
  paymentType: "coupon",
  grossAmount: zmw("94.95"),
  withholdingTax: zmw("14.24"),
  netAmount: zmw("80.71"),
  status: "paid",
  actualPaymentDate: "2026-11-11",
};
const scheduledCoupon: GrzBondPayment = {
  ...paidCoupon,
  id: "00000000-0000-4000-8000-000000000012",
  paymentDate: "2027-05-10",
  status: "scheduled",
  actualPaymentDate: null,
};
const zeroCoupon: GrzBondPayment = {
  ...scheduledCoupon,
  id: "00000000-0000-4000-8000-000000000021",
  paymentDate: "2027-03-10",
  grossAmount: zmw("0.00"),
  withholdingTax: zmw("0.00"),
  netAmount: zmw("0.00"),
};

const couponBond: GrzBond = {
  id: "00000000-0000-4000-8000-000000000010",
  bondName: "Synthetic coupon bond",
  isin: null,
  tenorYears: 5,
  faceValue: zmw("1000.00"),
  purchasePrice: zmw("950.00"),
  purchaseDate: "2026-05-10",
  purchaseYield: null,
  couponRate: "0.1899",
  couponFrequency: 2,
  maturityDate: "2031-05-10",
  status: "active",
  createdAt: "2026-05-10T00:00:00.000Z",
  payments: [paidCoupon, scheduledCoupon],
};
const zeroCouponBond: GrzBond = {
  ...couponBond,
  id: "00000000-0000-4000-8000-000000000020",
  bondName: "Synthetic zero coupon bond",
  purchaseDate: "2026-03-10",
  couponRate: "0.0000",
  maturityDate: "2031-03-10",
  createdAt: "2026-03-10T00:00:00.000Z",
  payments: [zeroCoupon],
};

function ViewingCurrency() {
  const { currency } = useSettings();
  return <output aria-label="Viewing currency">{currency}</output>;
}

it("keeps scheduled payment amounts in booked ZMW for a viewer using USD", async () => {
  const settings: DisplaySettings = {
    userId: "00000000-0000-4000-8000-000000000001",
    currency: "USD", numberFormat: "US", theme: "light", locale: "en-US",
    timezone: "Africa/Lusaka", dateFormat: "MM/DD/YYYY", currencyPosition: "before",
    firstDayOfWeek: "Sunday", viewMode: "comfortable", dashboardWidgets: null,
    createdAt: "2026-03-10T00:00:00.000Z", updatedAt: "2026-05-10T00:00:00.000Z",
  };
  const bondRead = Promise.withResolvers<Response>();
  const transport = vi.mocked(protectedFetch);
  transport.mockImplementation(async (input, init) => {
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.credentials).toBe("include");
    if (input === "/api/settings/display") return Response.json({ success: true, data: { settings } });
    if (input === "/api/grz/bonds") return bondRead.promise;
    throw new Error("Unexpected fixture request: " + String(input));
  });

  const client = createDataQueryClient();
  const originalTheme = document.documentElement.className;
  try {
    render(
      <QueryClientProvider client={client}>
        <SettingsProvider>
          <ViewingCurrency />
          <BondLadder />
        </SettingsProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(screen.getByLabelText("Viewing currency")).toHaveTextContent(/^USD$/));
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    await act(async () => bondRead.resolve(Response.json({ success: true, data: [couponBond, zeroCouponBond] })));

    const table = await screen.findByRole("table");
    expect(within(table).getByRole("columnheader", { name: "Amount (Net)" })).toBeVisible();
    const rows = within(table).getAllByRole("row");
    expect(rows).toHaveLength(3);
    const [, early, later] = rows;
    expect(within(early).getByRole("cell", { name: "Mar 10, 2027" })).toBeVisible();
    expect(within(later).getByRole("cell", { name: "May 10, 2027" })).toBeVisible();
    expect(within(later).getByRole("cell", { name: "Synthetic coupon bond" })).toBeVisible();
    expect(within(table).queryByRole("cell", { name: "Nov 10, 2026" })).not.toBeInTheDocument();
    expect(transport.mock.calls.map(([input]) => input).sort()).toEqual(["/api/grz/bonds", "/api/settings/display"]);

    expect(within(later).getByRole("cell", { name: "K80.71" })).toBeVisible();
    expect(within(later).queryByRole("cell", { name: "$80.71" })).not.toBeInTheDocument();
    expect(within(early).getByRole("cell", { name: "K0.00" })).toBeVisible();
  } finally {
    cleanup();
    client.clear();
    setCalendarTimeZone(undefined);
    document.documentElement.className = originalTheme;
    transport.mockReset();
  }
});
