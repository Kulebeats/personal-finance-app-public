/**
 * GoalProjectionCalculator hits POST /api/goals/calculate-projection — a
 * route that did not exist server-side (client-server contract gap, see
 * docs/reviews/production-readiness-audit-v2-2026-07-11.md). This test
 * proves the component calls the real, now-wired route and renders the
 * server's projection result.
 */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/api";
import { GoalProjectionCalculator } from "../GoalProjectionCalculator";

const jsonResponse = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });

interface RecordedCall {
  url: string;
  init: RequestInit | undefined;
}

const createWrapper = () => {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return function Wrapper({ children }: { children: ReactNode }) {
    return (
      <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
    );
  };
};

/** An older server's reply: no figures before inflation. */
const olderReply = { projectedAmount: 2718.28, totalContributed: 2200, requiredMonthlyContribution: null };

describe("GoalProjectionCalculator", () => {
  const calls: RecordedCall[] = [];
  let reply: Record<string, unknown> = olderReply;

  beforeEach(() => {
    calls.length = 0;
    reply = olderReply;
    clearCsrfToken();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes("/api/csrf-token")) {
          return jsonResponse({ csrfToken: "test-csrf" });
        }
        if (url.includes("/api/settings/display")) {
          // Not under test here — GoalProjectionCalculator's formatCurrency
          // call falls back to ZMW/US defaults while this is unresolved.
          return jsonResponse({ error: { message: "not needed" } }, 404);
        }
        calls.push({ url, init });
        return jsonResponse({
          success: true,
          data: reply,
        });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("POSTs the real /api/goals/calculate-projection route with x-csrf-token and renders the result", async () => {
    const user = userEvent.setup();
    render(<GoalProjectionCalculator />, { wrapper: createWrapper() });

    await user.click(
      screen.getByRole("button", { name: /calculate projection/i }),
    );

    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].url).toBe("/api/goals/calculate-projection");
    expect(calls[0].init?.method).toBe("POST");
    expect(
      (calls[0].init?.headers as Record<string, string>)["x-csrf-token"],
    ).toBe("test-csrf");

    const body = JSON.parse(String(calls[0].init?.body));
    // Defaults from the component's initial state.
    expect(body).toMatchObject({
      currentAmount: 0,
      monthlyContribution: 1000,
      returnRate: 12,
      inflationRate: 5,
      years: 5,
    });

    // Renders the server's response, not a client-computed guess.
    await waitFor(() =>
      expect(screen.getByText("K2,718.28")).toBeInTheDocument(),
    );
  });

  it("keeps describing the values a result was calculated from while the inputs change", async () => {
    const user = userEvent.setup();
    render(<GoalProjectionCalculator />, { wrapper: createWrapper() });
    await user.click(screen.getByRole("button", { name: /calculate projection/i }));
    expect(await screen.findByText("Projected Value in 5 Years")).toBeInTheDocument();
    // At 5% inflation the older reply cannot say what the growth was.
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.queryByText("K518.28")).not.toBeInTheDocument();

    fireEvent.change(screen.getByRole("spinbutton", { name: "Time Horizon (Years)" }), { target: { value: "20" } });
    expect(screen.getByText("Projected Value in 5 Years")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /calculate projection/i }));
    expect(await screen.findByText("Projected Value in 20 Years")).toBeInTheDocument();
    expect(JSON.parse(String(calls[1].init?.body))).toMatchObject({ years: 20 });
  });

  it("shows the server's growth before inflation, never a loss made by inflation (NEW-35)", async () => {
    reply = { projectedAmount: 1090.91, nominalAmount: 1200, totalContributed: 1200, totalInterest: 0, requiredMonthlyContribution: null };
    render(<GoalProjectionCalculator />, { wrapper: createWrapper() });
    await userEvent.setup().click(screen.getByRole("button", { name: /calculate projection/i }));

    expect(await screen.findByText("K1,090.91")).toBeInTheDocument();
    expect(screen.getByText("K1,200.00 before inflation")).toBeInTheDocument();
    expect(screen.getByText("Investment Growth (before inflation)").nextElementSibling).toHaveTextContent(/^K0\.00$/);
  });
});
