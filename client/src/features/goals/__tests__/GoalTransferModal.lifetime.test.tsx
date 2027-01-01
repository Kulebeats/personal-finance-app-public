import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { webcrypto } from "node:crypto";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Goals from "@/pages/Goals";
import type { GoalWire } from "../goalMoney";
import type { Goal } from "../types";
import type { AccountContributionInput } from "../hooks/useContributeFromAccount";

const mocks = vi.hoisted(() => ({
  apiCall: vi.fn<(endpoint: string, options: RequestInit) => Promise<unknown>>(),
  toast: vi.fn(),
}));

vi.mock("@/lib/api", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/api")>(),
  apiCall: mocks.apiCall,
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("@/components/Layout", () => ({
  default: ({ children }: { children: ReactNode }) => <main>{children}</main>,
}));
vi.mock("@/features/goals/hooks/useGoalsData", () => ({
  useGoalsData: () => ({ isLoading: false }),
}));
vi.mock("@/features/goals/components/GoalList", () => ({
  GoalList: ({ onOpenTransfer }: { onOpenTransfer: () => void }) => (
    <button onClick={onOpenTransfer}>Create goal transfer</button>
  ),
}));
vi.mock("@/features/goals/components/GoalAccountsModal", () => ({ GoalAccountsModal: () => null }));
vi.mock("@/features/goals/components/GoalCreationWizard", () => ({ GoalCreationWizard: () => null }));
vi.mock("@/features/goals/components/GoalDetailModal", () => ({ GoalDetailModal: () => null }));

const originalGoal: Goal = {
  id: "rainy-day",
  householdId: "household",
  name: "Rainy day",
  type: "save_up",
  currency: "ZMW",
  currentAmount: "0.00",
  targetAmount: "1000.00",
  progressAvailability: "available",
  status: "on_track",
  isArchived: false,
  isCompleted: false,
  startDate: "2026-12-01",
  createdAt: "2026-12-01T00:00:00Z",
  updatedAt: "2026-12-01T00:00:00Z",
};
const replacementGoal = { ...originalGoal, id: "holiday", name: "Holiday" };
const account = { id: "checking", name: "Checking", type: "checking", currency: "ZMW" };
let goals: Array<typeof originalGoal>;
let queryClient: QueryClient;

vi.mock("@/hooks/useGoals", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/useGoals")>(),
  useGoals: () => ({ data: goals }),
}));
vi.mock("@/hooks/useAccounts", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/hooks/useAccounts")>(),
  useAccounts: () => ({ data: [account] }),
}));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({ data: undefined }) }));

// Use native Select controls in jsdom, as in GoalTransferModal.source.test.tsx.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: {
    value: string;
    onValueChange: (value: string) => void;
    children: ReactNode;
  }) => (
    <select value={value} onChange={(event) => onValueChange(event.target.value)}>
      <option value="">Choose</option>
      {children}
    </select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <option value={value}>{children}</option>
  ),
}));

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  mocks.apiCall.mockReset().mockRejectedValue(new Error("Unexpected contribution request"));
  mocks.toast.mockReset();
  goals = [originalGoal, replacementGoal];
  queryClient = new QueryClient({ defaultOptions: { mutations: { retry: false } } });
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const dialog = () => within(screen.getByRole("dialog", { name: "Transfer / Contribute" }));
const submit = () => dialog().getByRole("button", { name: "Transfer" });
const overfundRefusal = () => Object.assign(
  new Error("This contribution would take the goal past its target. Confirm overfunding to record it anyway."),
  { status: 409, code: "CONFLICT" },
);

const goalReadbackFailure = () => Object.assign(new Error("Goal not found"), {
  status: 404,
  code: "NOT_FOUND",
});
const unconfirmedTitle = /not (?:be )?confirm|unconfirmed/i;

function success(replayed = false) {
  const goal: GoalWire = {
    ...originalGoal,
    currentAmount: { amount: "10.55", currency: "ZMW" },
    targetAmount: { amount: "1000.00", currency: "ZMW" },
  };
  return { success: true, data: { transactionId: "recorded-expense", replayed, goal } };
}

function deferredContribution() {
  let resolve!: (answer: ReturnType<typeof success>) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ReturnType<typeof success>>((fulfill, refuse) => {
    resolve = fulfill;
    reject = refuse;
  });
  return { promise, resolve, reject };
}

function renderGoals(dialogOpenings = 1) {
  globalThis.expectConsoleMessage?.("warn", /Missing `Description` or `aria-describedby/, dialogOpenings);
  const page = (showGoals = true) => (
    <QueryClientProvider client={queryClient}>{showGoals ? <Goals /> : null}</QueryClientProvider>
  );
  const view = render(page());
  return {
    user: userEvent.setup(),
    refresh: () => view.rerender(page()),
    leave: () => view.rerender(page(false)),
  };
}

async function draft(
  user: ReturnType<typeof userEvent.setup>,
  goal = originalGoal,
  amount = "10.55",
  reason = "First contribution",
) {
  await user.click(screen.getByRole("button", { name: "Create goal transfer" }));
  await user.click(dialog().getByRole("tab", { name: "From Account" }));
  const [from, to] = dialog().getAllByRole("combobox");
  await user.selectOptions(from, account.id);
  await user.selectOptions(to, goal.id);
  await user.type(dialog().getByLabelText("Amount"), amount);
  await user.type(dialog().getByLabelText(/reason/i), reason);
}

function firstRequest() {
  expect(mocks.apiCall).toHaveBeenCalledTimes(1);
  const [endpoint, options] = mocks.apiCall.mock.calls[0]!;
  expect(endpoint).toBe("/goals/rainy-day/contributions/from-account");
  expect(options.method).toBe("POST");
  expect(options.body).toEqual(expect.any(String));
  const input = JSON.parse(options.body as string) as AccountContributionInput;
  expect(input).toMatchObject({
    accountId: account.id,
    amount: { amount: "10.55", currency: "ZMW" },
    reason: "First contribution",
    date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/),
    idempotencyKey: expect.any(String),
  });
  expect(input.idempotencyKey).not.toBe("");
  expect(input.confirmOverfund).toBeUndefined();
  return { endpoint, options, input };
}

describe("Goals page account contribution dialog", () => {
  it.each(["success", "overfund refusal"] as const)(
    "keeps the replacement draft when the cancelled dialog receives a late %s",
    async (outcome) => {
      const pending = deferredContribution();
      mocks.apiCall.mockReturnValueOnce(pending.promise);
      const { user } = renderGoals(2);
      await draft(user);
      expect(dialog().queryByRole("checkbox")).not.toBeInTheDocument();
      await user.click(submit());
      await waitFor(() => expect(mocks.apiCall).toHaveBeenCalledTimes(1));
      firstRequest();
      await waitFor(() => expect(dialog().getByRole("button", { name: /transferring/i })).toBeDisabled());
      expect(queryClient.isMutating()).toBe(1);

      await user.click(dialog().getByRole("button", { name: "Cancel" }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      await draft(user, replacementGoal, "25.75", "Replacement contribution");
      expect(dialog().queryByRole("checkbox")).not.toBeInTheDocument();

      await act(async () => {
        if (outcome === "success") pending.resolve(success());
        else pending.reject(overfundRefusal());
      });
      const terminalStatus = outcome === "success" ? "success" : "error";
      await waitFor(() => expect(queryClient.getMutationCache().getAll()[0]?.state.status).toBe(terminalStatus));

      expect(dialog().getAllByRole("combobox").map((select) => (select as HTMLSelectElement).value))
        .toEqual([account.id, replacementGoal.id]);
      expect(dialog().getByLabelText("Amount")).toHaveValue(25.75);
      expect(dialog().getByLabelText(/reason/i)).toHaveValue("Replacement contribution");
      expect(dialog().queryByRole("checkbox")).not.toBeInTheDocument();
      await waitFor(() => expect(submit()).toBeEnabled());
      expect(mocks.apiCall).toHaveBeenCalledTimes(1);
    },
  );

  it("closes the current dialog when its own contribution succeeds", async () => {
    mocks.apiCall.mockResolvedValueOnce(success());
    const { user } = renderGoals();
    await draft(user);
    await user.click(submit());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    firstRequest();
  });

  it("lets the current dialog answer its own overfund refusal", async () => {
    mocks.apiCall.mockRejectedValueOnce(overfundRefusal()).mockResolvedValueOnce(success());
    const { user } = renderGoals();
    await draft(user);
    expect(dialog().queryByRole("checkbox")).not.toBeInTheDocument();
    await user.click(submit());
    const confirmation = await dialog().findByRole("checkbox");
    const { endpoint, options, input } = firstRequest();
    expect(confirmation).not.toBeChecked();
    expect(submit()).toBeDisabled();

    await user.click(confirmation);
    await waitFor(() => expect(submit()).toBeEnabled());
    await user.click(submit());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mocks.apiCall).toHaveBeenCalledTimes(2);
    const [confirmedEndpoint, confirmedOptions] = mocks.apiCall.mock.calls[1]!;
    expect(confirmedEndpoint).toBe(endpoint);
    expect(confirmedOptions.method).toBe(options.method);
    expect(JSON.parse(confirmedOptions.body as string)).toEqual({ ...input, confirmOverfund: true });
  });

  it("keeps a 404 outcome unconfirmed and resends the identical request after the goal disappears", async () => {
    // The contribution route may commit before the final viewer-goal read returns 404.
    mocks.apiCall.mockRejectedValueOnce(goalReadbackFailure()).mockResolvedValueOnce(success(true));
    const { user, refresh } = renderGoals();
    await draft(user);
    await user.click(submit());
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(unconfirmedTitle) }),
    ));
    const { endpoint, options } = firstRequest();
    expect(mocks.toast).not.toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringMatching(/contribution not recorded/i) }),
    );

    goals = [replacementGoal];
    refresh();
    expect(dialog().getAllByRole("combobox")[1]).toHaveValue(originalGoal.id);
    await waitFor(() => expect(submit()).toBeEnabled());
    await user.click(submit());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(mocks.apiCall).toHaveBeenCalledTimes(2);
    expect(mocks.apiCall.mock.calls[1]?.slice(0, 2)).toEqual([endpoint, options]);
  });

  it("directs an unconfirmed contribution to history after leaving Goals", async () => {
    const pending = deferredContribution();
    mocks.apiCall.mockReturnValueOnce(pending.promise);
    const { user, leave } = renderGoals();
    await draft(user);
    await user.click(submit());
    await waitFor(() => expect(mocks.apiCall).toHaveBeenCalledTimes(1));
    firstRequest();

    leave();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(queryClient.isMutating()).toBe(1);
    await act(async () => { pending.reject(goalReadbackFailure()); });

    await waitFor(() => expect(mocks.toast).toHaveBeenCalledOnce());
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({
      title: expect.stringMatching(unconfirmedTitle),
      description: expect.stringMatching(/\bhistory\b/i),
    }));
    expect(mocks.toast).not.toHaveBeenCalledWith(expect.objectContaining({
      description: expect.stringMatching(/\btransfer again\b/i),
    }));
    expect(mocks.apiCall).toHaveBeenCalledTimes(1);
  });
});
