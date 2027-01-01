import { act, renderHook, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const apiCall = vi.hoisted(() => vi.fn());
vi.mock("@/lib/api", () => ({ apiCall }));

import { isOverfundRefusal, useContributeFromAccount } from "../hooks/useContributeFromAccount";

/** #245, Astra round 2: an account-to-goal contribution is one server write. */
function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

const input = {
  accountId: "acc-1", amount: { amount: "10.00", currency: "USD" }, date: "2026-10-15",
  idempotencyKey: "11111111-1111-4111-8111-111111111111",
};

describe("useContributeFromAccount", () => {
  it("sends the expense and its link as one request, with the contribution's key", async () => {
    apiCall.mockResolvedValueOnce({ success: true, data: { transactionId: "txn-1", replayed: false,
      goal: { id: "goal-1", currency: "USD", currentAmount: { amount: "10.00", currency: "USD" }, targetAmount: "100.00" } } });
    const { result } = renderHook(() => useContributeFromAccount("goal-1"), { wrapper });
    await act(async () => {
      const contribution = await result.current.mutateAsync({ ...input, confirmOverfund: true });
      expect(contribution).toMatchObject({ transactionId: "txn-1", replayed: false,
        goal: { id: "goal-1", currency: "USD", currentAmount: "10.00", targetAmount: "100.00" } });
    });
    expect(apiCall).toHaveBeenCalledTimes(1);
    expect(apiCall.mock.calls[0].slice(0, 2)).toEqual(["/goals/goal-1/contributions/from-account", {
      method: "POST", body: JSON.stringify({ ...input, confirmOverfund: true }),
    }]);
  });

  it("refuses an offline contribution when the selected goal changes before reconnect", async () => {
    const wasOnline = onlineManager.isOnline();
    const client = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
    function Harness({ children }: { children: ReactNode }) {
      return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    }

    const onlineInput = {
      ...input, accountId: "acc-2", amount: { amount: "25.00", currency: "USD" },
      idempotencyKey: "22222222-2222-4222-8222-222222222222",
    };
    apiCall.mockReset().mockResolvedValue({ success: true, data: {
      transactionId: "txn-2", replayed: false,
      goal: { id: "goal-2", currency: "USD", currentAmount: onlineInput.amount, targetAmount: "100.00" },
    } });

    let unmount: (() => void) | undefined;
    try {
      onlineManager.setOnline(false);
      const hook = renderHook(({ goalId }) => useContributeFromAccount(goalId), {
        wrapper: Harness, initialProps: { goalId: "goal-1" },
      });
      unmount = hook.unmount;

      let offlineOutcome: "resolved" | "refused" | undefined;
      await act(async () => {
        void hook.result.current.mutateAsync(input).then(
          () => { offlineOutcome = "resolved"; },
          () => { offlineOutcome = "refused"; },
        );
      });
      // Refused here at once, not paused until the connection returns.
      await waitFor(() => expect(offlineOutcome).toBeDefined());
      expect(apiCall).not.toHaveBeenCalled();

      hook.rerender({ goalId: "goal-2" });
      act(() => { onlineManager.setOnline(true); });
      await waitFor(() => {
        expect(offlineOutcome).toBeDefined();
        expect(client.isMutating()).toBe(0);
      });
      expect(apiCall).not.toHaveBeenCalled();
      expect(offlineOutcome).toBe("refused");

      await act(async () => {
        expect(await hook.result.current.mutateAsync(onlineInput)).toMatchObject({
          transactionId: "txn-2", goal: { id: "goal-2", currentAmount: "25.00" },
        });
      });
      expect(apiCall).toHaveBeenCalledTimes(1);
      const [endpoint, request] = apiCall.mock.calls[0]!;
      expect(endpoint).toBe("/goals/goal-2/contributions/from-account");
      expect(request.method).toBe("POST");
      expect(JSON.parse(request.body)).toEqual(onlineInput);
    } finally {
      unmount?.();
      client.clear();
      onlineManager.setOnline(wasOnline);
      apiCall.mockReset();
    }
  });

  it("tells the over-fund 409 apart from the constant hidden-goal refusal", () => {
    const overfund = Object.assign(new Error("This contribution of K200.00 would take the goal past its target. Confirm overfunding to record it anyway."), { status: 409 });
    const hidden = Object.assign(new Error("This goal's progress includes sources you cannot see, so you cannot add to it or edit it."), { status: 409 });
    expect([isOverfundRefusal(overfund), isOverfundRefusal(hidden)]).toEqual([true, false]);
  });
});
