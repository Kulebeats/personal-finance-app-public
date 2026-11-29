import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setCalendarTimeZone, setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import type { GrzBond, GrzBondPayment } from "@/hooks/useGrzSecurities";
import { emptyEvidenceFields, evidenceRecordedMessage, makeEvidencePayload } from "../grzEvidenceContract";
import { PrincipalReceiptAction } from "../components/PrincipalReceiptForm";
import { AddGrzTBillModal } from "../components/AddGrzTBillModal";

// NEW-15: 22:30 UTC on 30 November is 00:30 on 1 December in Lusaka (UTC+2) and
// 17:30 on 30 November in this spec's browser zone (America/New_York).
const session = vi.hoisted(() => ({
  status: { state: "ready", household: { role: "member" } },
  lifetime: { operation: { active: true, id: "synthetic-lifetime" } },
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => session }));
vi.mock("@/hooks/useGrzSecurities", () => ({
  grzKeys: { bonds: () => ["grz", "bonds"] },
  useCreateGrzTBill: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/useAccounts", () => ({ accountKeys: { all: ["accounts"] }, useAccounts: () => ({ data: [], isLoading: false, isError: false }) }));
vi.mock("@/hooks/useTransactions", () => ({ transactionKeys: { all: ["transactions"] }, useTransactions: () => ({ data: undefined }) }));
vi.mock("@/hooks/use-reports", () => ({ invalidateReportsForChange: vi.fn() }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQueryClient: () => ({ invalidateQueries: vi.fn() }),
  useMutation: () => ({ isPending: false, isError: false, mutate: vi.fn(), reset: vi.fn() }),
}));

async function setZones(household: string | null, display: string | null) {
  setHouseholdCalendarTimeZone(household); setCalendarTimeZone(display);
  await Promise.resolve(); // subscribers hear of it in a microtask
}
beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-11-30T22:30:00Z"));
  await setZones("Africa/Lusaka", null);
});
afterEach(async () => { cleanup(); vi.useRealTimers(); await setZones(null, null); });

const zmw = (amount: string) => ({ amount, currency: "ZMW" });
const payment = {
  id: "00000000-0000-4000-8000-000000000001", paymentDate: "2026-12-01", paymentType: "principal",
  grossAmount: zmw("1000.00"), withholdingTax: null, netAmount: zmw("1000.00"), status: "scheduled", actualPaymentDate: null,
} as GrzBondPayment;
const bond = {
  id: "00000000-0000-4000-8000-000000000002", accountId: "00000000-0000-4000-8000-000000000003", isin: "ZM0000000017",
  status: "active", faceValue: zmw("1000.00"), purchasePrice: zmw("1000.00"), purchaseDate: "2026-01-05", maturityDate: "2030-01-05",
} as unknown as GrzBond;

it("NEW-15: a principal due on the household's today can be recorded, and the receipt date is bounded by that day", () => {
  render(<PrincipalReceiptAction payment={payment} active />);
  const record = screen.getByRole("button", { name: "Record principal" });
  expect(record).toBeEnabled();
  fireEvent.click(record);
  expect(screen.getByLabelText("Receipt date")).toHaveAttribute("max", "2026-12-01");
});

it("NEW-15: GRZ evidence dated the household's today is accepted and reported as today's", () => {
  const fields = { ...emptyEvidenceFields(), sourceKind: "custodian_statement", sourceDate: "2026-12-01", sourceReference: "Synthetic statement",
    principalCost: "1000.00", purchasedInterest: "0.00", acquisitionFees: "0.00" };
  expect(makeEvidencePayload("acquisition", bond, fields, "00000000-0000-4000-8000-000000000004").sourceDate).toBe("2026-12-01");
  expect(evidenceRecordedMessage("market", "2026-12-01")).toBe("Market evidence recorded.");
  expect(evidenceRecordedMessage("market", "2026-11-30")).toBe("Historical market evidence recorded. It does not establish today's value.");
});

it("NEW-15: a T-bill's maturity is the purchase date plus the tenor in calendar days, across a DST change", () => {
  render(<AddGrzTBillModal open><button>Record</button></AddGrzTBillModal>);
  fireEvent.change(screen.getByLabelText("Purchase Date"), { target: { value: "2026-03-01" } });
  expect(screen.getByLabelText("Maturity Date")).toHaveValue("2026-05-31");
});
