/**
 * NEW-37: in flex mode the Fixed / Flexible / Non-Monthly headers are display
 * groups built from the real groups, so their ids are not in the hook's state.
 * Their header is a button with aria-expanded; clicking it must collapse it.
 */
import { describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { useCreateBudget } from "@/hooks/useBudgets";
import { useBudgetGroups } from "../useBudgetGroups";

vi.mock("@/hooks/useBudgets", () => ({
  ensureFlexBudget: vi.fn(),
  useCreateBudget: vi.fn(),
  useUpdateBudget: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

const createBudget = { mutate: vi.fn(), mutateAsync: vi.fn() } as unknown as ReturnType<typeof useCreateBudget>;

// Stable references: the hook rebuilds its groups whenever these change.
const FLEX_PROPS: Parameters<typeof useBudgetGroups>[0] = {
  apiBudgets: [],
  categories: [],
  categoryGroups: [],
  budgetSystem: "flex",
  isBudgetView: true,
  selectedYear: 2026,
  selectedMonth: 11,
  reportingCurrency: "ZMW",
  createBudget,
  setLocation: vi.fn(),
};

function renderFlexGroups() {
  return renderHook(() => useBudgetGroups(FLEX_PROPS));
}

const flexible = (groups: { id: string; expanded?: boolean }[]) =>
  groups.find((group) => group.id === "flexible-expenses");

describe("useBudgetGroups flex display groups", () => {
  it("collapses and re-expands the Flexible group when its header is toggled", () => {
    const { result } = renderFlexGroups();
    expect(flexible(result.current.displayGroups)?.expanded).toBe(true);

    act(() => result.current.toggleGroup("flexible-expenses"));
    expect(flexible(result.current.displayGroups)?.expanded).toBe(false);

    act(() => result.current.toggleGroup("flexible-expenses"));
    expect(flexible(result.current.displayGroups)?.expanded).toBe(true);
  });
});
