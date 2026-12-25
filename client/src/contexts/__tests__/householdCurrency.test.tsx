/**
 * NEW-35: the server works household totals out in the household's currency.
 * A member's own display currency converts nothing, so it must not label them.
 */
import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { HouseholdCalendarZone } from "@/components/session/HouseholdCalendarZone";
import { SettingsProvider, useFormatters } from "@/contexts/SettingsContext";
import { useFormat } from "@/hooks/use-format";

const household = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("@/hooks/use-settings", () => ({
  useDisplaySettings: () => ({ data: { currency: "USD", numberFormat: "US" }, isLoading: false }),
  useHousehold: () => ({ data: household.current }),
}));

function Amounts() {
  const { formatCurrency, currency } = useFormatters();
  const format = useFormat();
  return <>
    <p data-testid="total">{formatCurrency(1234.5)}</p>
    <p data-testid="format">{format.formatCurrency(1234.5)}</p>
    <p data-testid="own">{formatCurrency(10, "GBP")} {format.formatCurrency(10, "GBP")}</p>
    <p data-testid="code">{currency}</p>
  </>;
}
const show = () => render(<SettingsProvider><HouseholdCalendarZone><Amounts /></HouseholdCalendarZone></SettingsProvider>);

it("labels a household total in the household's currency, whatever the member's setting", () => {
  household.current = { household: { id: "h1", currency: "ZMW", timeZone: null } };
  show();
  expect(screen.getByTestId("total")).toHaveTextContent("K1,234.50");
  expect(screen.getByTestId("format")).toHaveTextContent("K1,234.50");
  expect(screen.getByTestId("code")).toHaveTextContent("ZMW");
  expect(screen.getByTestId("own")).toHaveTextContent("£10.00 £10.00");
});

it("shows no currency until the household is known", () => {
  household.current = undefined;
  show();
  expect(screen.getByTestId("total")).toHaveTextContent(/^1,234\.50$/);
  expect(screen.getByTestId("format")).toHaveTextContent(/^1,234\.50$/);
});
