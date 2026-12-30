import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { protectedFetch } from "@/lib/protected-fetch";
import { useReportsDebt } from "../use-reports";

vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ timezone: "Africa/Lusaka", currency: "USD" }) }));
vi.mock("@/lib/protected-fetch", () => ({
  protectedFetch: vi.fn(() => { throw new Error("The opt-in debt mock must not send a request"); }),
}));

it("keeps requested dates and ZMW payment amounts in the opt-in debt report", async () => {
  const dates = { from: "2024-02-29", to: "2024-05-15" };
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );

  vi.stubEnv("VITE_USE_MOCK_REPORTS_DATA", "true");
  vi.stubGlobal("fetch", protectedFetch);
  try {
    const { result } = renderHook(() => useReportsDebt(dates), { wrapper });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));

    const report = result.current.data;
    expect(report).toMatchObject({ range: { ...dates, currency: "ZMW" }, baseCurrency: "ZMW" });
    const payments = report?.paymentTrend ?? [];
    expect(payments.length).toBeGreaterThan(0);
    for (const { amount } of payments) {
      expect(amount).toEqual({ amount: expect.stringMatching(/^\d+\.\d{2}$/), currency: "ZMW" });
    }
    expect(protectedFetch).not.toHaveBeenCalled();
  } finally {
    cleanup();
    client.clear();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
