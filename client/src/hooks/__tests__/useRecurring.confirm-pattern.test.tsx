import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { useConfirmPattern, type DetectedPattern } from "../useRecurring";

const { apiCall } = vi.hoisted(() => ({ apiCall: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiCall }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const pattern: DetectedPattern = {
  name: "Gym pass", type: "expense", estimatedAmount: { amount: "150.00", currency: "ZMW" }, amountVariance: 0,
  frequency: "weekly", confidence: 95, occurrences: 4, sampleTransactionIds: ["t1"],
  suggestedStartDate: "2026-12-01", suggestedNextDueDate: "2026-12-29",
};

it("reads transactions again after a pattern becomes a rule, since its transactions are now recurring", async () => {
  const queryClient = new QueryClient();
  queryClient.setQueryData(["transactions", "list"], []);
  apiCall.mockResolvedValue({ data: { name: "Gym pass" } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useConfirmPattern(), { wrapper });

  await act(async () => { await result.current.mutateAsync({ pattern, accountId: "a1" }); });

  expect(queryClient.getQueryState(["transactions", "list"])?.isInvalidated).toBe(true);
});
