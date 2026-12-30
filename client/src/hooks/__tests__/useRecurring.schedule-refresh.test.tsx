import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { recurringKeys, useSkipRecurring, useUpdateRecurring } from "../useRecurring";

const { apiCall } = vi.hoisted(() => ({ apiCall: vi.fn() }));
vi.mock("@/lib/api", () => ({ apiCall }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

it.each([
  ["an edit", useUpdateRecurring, { id: "r1", data: { nextDueDate: "2027-02-20" } }],
  ["a skip", useSkipRecurring, { id: "r1", occurrenceDate: "2027-01-15" }],
] as const)("reads upcoming bills and the summary again after %s, since both use the next due date", async (_label, useAction, input) => {
  const queryClient = new QueryClient();
  const keys = [recurringKeys.list(), recurringKeys.list({ includePaused: true }), recurringKeys.upcoming(30), recurringKeys.summary(), recurringKeys.calendar()];
  keys.forEach((key) => queryClient.setQueryData(key, []));
  apiCall.mockResolvedValue({ data: { id: "r1", name: "Rent", nextDueDate: "2027-02-20" } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  const { result } = renderHook(() => useAction(), { wrapper });

  await act(async () => { await (result.current.mutateAsync as (value: typeof input) => Promise<unknown>)(input); });

  expect(keys.filter((key) => !queryClient.getQueryState(key)?.isInvalidated)).toEqual([]);
});
