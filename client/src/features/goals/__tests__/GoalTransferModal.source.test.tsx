/** What the Transfer / Contribute dialog may send: a source and a target that are really chosen, in the source's currency. */
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { webcrypto } from "node:crypto";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Goal } from "@/hooks/useGoals";
import { HouseholdActionOfflineError } from "@/hooks/household-action-online";
import { GoalTransferModal } from "../components/GoalTransferModal";

const mocks = vi.hoisted(() => ({ contribute: vi.fn(), transfer: vi.fn(), toast: vi.fn(),
  categories: undefined as { groups: unknown[]; categories: unknown[] } | undefined,
  goals: [] as unknown[], accounts: [] as unknown[] }));
const goalRow = (id: string, name: string, currency = "ZMW") => ({ id, name, type: "save_up", currency,
  currentAmount: "0.00", targetAmount: "1000.00", isArchived: false });
const rainyDay = goalRow("rainy", "Rainy day");
const allGoals = [rainyDay, goalRow("holiday", "Holiday"), goalRow("trip", "Trip", "USD"), goalRow("car", "Car", "USD")];
const dollars = { id: "dollars", name: "Dollars", type: "savings", currency: "USD" };
vi.mock("@/hooks/useGoals", () => ({
  useGoals: () => ({ data: mocks.goals }),
  useTransferBetweenGoals: () => ({ mutateAsync: mocks.transfer, isPending: false }),
}));
vi.mock("@/hooks/useAccounts", () => ({ useAccounts: () => ({ data: mocks.accounts }) }));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({ data: mocks.categories }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("../hooks/useContributeFromAccount", () => ({
  isOverfundRefusal: (error: unknown) => error instanceof Error && error.message.startsWith("Confirm overfunding"),
  useContributeFromAccount: () => ({ mutateAsync: mocks.contribute, isPending: false }),
}));
// Radix Select does not open in jsdom; a native select keeps the real form and tabs under test.
vi.mock("@/components/ui/select", () => ({
  Select: ({ value, onValueChange, children }: { value?: string; onValueChange?: (value: string) => void; children?: ReactNode }) => (
    <select value={value ?? ""} onChange={(event) => onValueChange?.(event.target.value)}><option value="">Choose</option>{children}</select>
  ),
  SelectTrigger: () => null,
  SelectValue: () => null,
  SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children?: ReactNode }) => <option value={value}>{children}</option>,
}));

beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  for (const mock of [mocks.contribute, mocks.transfer, mocks.toast]) mock.mockReset().mockResolvedValue({});
  Object.assign(mocks, { categories: undefined, goals: allGoals, accounts: [dollars] });
  // The existing dialog has no description; keep that unrelated warning explicit.
  globalThis.expectConsoleMessage?.("warn", /Missing `Description` or `aria-describedby/);
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const source = () => screen.getAllByRole("combobox")[0];
const target = () => screen.getAllByRole("combobox")[1];
const submit = () => screen.getByRole("button", { name: "Transfer" });

describe("GoalTransferModal source and target", () => {
  it("asks for an account when a goal's dialog switches to From Account, and pays into that goal", async () => {
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
    await user.selectOptions(target(), "holiday");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    expect(submit()).toBeEnabled();

    await user.click(screen.getByRole("tab", { name: "From Account" }));
    expect(source()).toHaveValue("");
    expect(target()).toHaveValue("rainy");
    expect(submit()).toBeDisabled();

    await user.selectOptions(source(), "dollars");
    await user.click(submit());
    await waitFor(() => expect(mocks.contribute).toHaveBeenCalledOnce());
    expect(mocks.contribute.mock.calls[0][0]).toMatchObject({ accountId: "dollars", amount: { amount: "10.55", currency: "USD" } });
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ description: "Added 10.55 USD to Rainy day." }));

    await user.click(screen.getByRole("tab", { name: "Between Goals" }));
    expect(source()).toHaveValue("rainy");
    expect(target()).toHaveValue("");
    expect(submit()).toBeDisabled();
  });

  it("lets goals pay each other after the account tab asked for a budget category there is none of", async () => {
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} />);
    await user.click(screen.getByRole("tab", { name: "From Account" }));
    await user.click(screen.getByRole("switch", { name: "Track as Budget" }));
    expect(screen.getByText(/^Add a savings or investment category/)).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Between Goals" }));
    await user.selectOptions(source(), "rainy");
    await user.selectOptions(target(), "holiday");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    expect(submit()).toBeEnabled();
  });

  it.each(["expenses", "expense"])("tracks a contribution under a savings category in a group of type %s", async (type) => {
    mocks.categories = { groups: [{ id: "group", name: "Savings", type, isArchived: false }],
      categories: [{ id: "category", groupId: "group", name: "Goals", isArchived: false }] };
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
    await user.click(screen.getByRole("tab", { name: "From Account" }));
    await user.selectOptions(source(), "dollars");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    await user.click(screen.getByRole("switch", { name: "Track as Budget" }));
    expect(screen.getByText("Budget category: Goals")).toBeVisible();
    await user.click(submit());
    await waitFor(() => expect(mocks.contribute).toHaveBeenCalledOnce());
    expect(mocks.contribute.mock.calls[0][0]).toMatchObject({ categoryId: "category" });
  });

  it.each([
    ["is no longer one that can pay", { ...dollars, type: "credit" }],
    ["changes currency", { ...dollars, currency: "ZMW" }],
  ])("asks for the account again when it %s before anything is sent", async (_case, refetched) => {
    const user = userEvent.setup();
    const dialog = <GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />;
    const view = render(dialog);
    await user.click(screen.getByRole("tab", { name: "From Account" }));
    await user.selectOptions(source(), "dollars");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    expect(submit()).toBeEnabled();
    mocks.accounts = [refetched];
    view.rerender(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
    expect(source()).toHaveValue("");
    expect(submit()).toBeDisabled();
  });

  it("resends the same contribution after a lost answer, though the goal is finished and the account changed since", async () => {
    const user = userEvent.setup();
    const onClose = vi.fn();
    const view = render(<GoalTransferModal open onClose={onClose} />);
    await user.click(screen.getByRole("tab", { name: "From Account" }));
    await user.selectOptions(source(), "dollars");
    await user.selectOptions(target(), "trip");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    mocks.contribute.mockRejectedValueOnce(new TypeError("Failed to fetch"));
    await user.click(submit());
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledOnce());
    expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ title: "Contribution not confirmed",
      description: "It may have been recorded. Choose Transfer again without changing anything, or check the goal's history before entering a new one." }));

    Object.assign(mocks, { goals: allGoals.filter((goal) => goal.id !== "trip"), accounts: [{ ...dollars, type: "credit", currency: "ZMW" }] });
    view.rerender(<GoalTransferModal open onClose={onClose} />);
    expect(source()).toHaveValue("dollars");
    expect(target()).toHaveValue("trip");
    await user.click(submit());
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(mocks.contribute).toHaveBeenCalledTimes(2);
    expect(mocks.contribute.mock.calls[1]).toEqual(mocks.contribute.mock.calls[0]);
    expect(mocks.toast).toHaveBeenLastCalledWith(expect.objectContaining({ description: "Added 10.55 USD to Trip." }));
  });

  it("keeps showing and sending the first budget category while the answer is unknown, even past a rate limit", async () => {
    const filedUnder = (id: string, name: string) => ({ groups: [{ id: "group", name: "Savings", type: "expenses", isArchived: false }],
      categories: [{ id, groupId: "group", name, isArchived: false }] });
    mocks.categories = filedUnder("first", "Goals");
    const user = userEvent.setup();
    const view = render(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
    await user.click(screen.getByRole("tab", { name: "From Account" }));
    await user.selectOptions(source(), "dollars");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    await user.click(screen.getByRole("switch", { name: "Track as Budget" }));
    mocks.contribute.mockRejectedValueOnce(new TypeError("Failed to fetch"))
      .mockRejectedValueOnce(Object.assign(new Error("Too many requests"), { status: 429 }));
    for (const [sends, categories] of [[1, filedUnder("second", "Rainy goals")], [2, undefined]] as const) {
      await user.click(submit());
      await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(sends));
      mocks.categories = categories;
      view.rerender(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
      expect(screen.getByText("Budget category: Goals")).toBeVisible();
    }
    await user.click(submit());
    await waitFor(() => expect(mocks.contribute).toHaveBeenCalledTimes(3));
    const [first, second, third] = mocks.contribute.mock.calls;
    expect(first[0]).toMatchObject({ categoryId: "first" });
    expect([second, third]).toEqual([first, first]);
  });

  it.each([
    ["is recorded", null, "Contribution added"],
    ["is refused for going past the target", Object.assign(new Error("Confirm overfunding to record it anyway."), { status: 409 }), "Contribution not recorded"],
    ["is lost", new TypeError("Failed to fetch"), "Contribution not confirmed"],
  ])("leaves a newer draft alone when the contribution cancelled on screen %s", async (_case, failure, title) => {
    const answer = Promise.withResolvers<object>();
    mocks.contribute.mockReturnValueOnce(answer.promise);
    const user = userEvent.setup();
    const onClose = vi.fn();
    const view = render(<GoalTransferModal open onClose={onClose} />);
    const enterContribution = async (goal: string) => {
      await user.click(screen.getByRole("tab", { name: "From Account" }));
      await user.selectOptions(source(), "dollars");
      await user.selectOptions(target(), goal);
      await user.type(screen.getByLabelText("Amount"), "10.55");
    };
    await enterContribution("trip");
    await user.click(submit());
    await waitFor(() => expect(mocks.contribute).toHaveBeenCalledOnce());
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenCalledOnce();
    view.rerender(<GoalTransferModal open={false} onClose={onClose} />);
    view.rerender(<GoalTransferModal open onClose={onClose} />);
    await enterContribution("car");

    await act(async () => { if (failure) answer.reject(failure); else answer.resolve({}); });
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title })));
    expect(onClose).toHaveBeenCalledOnce();
    expect(target()).toHaveValue("car");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    expect(submit()).toBeEnabled();
  });

  it("forgets a contribution that never left while offline, and keeps one whose answer was lost", async () => {
    const user = userEvent.setup();
    const view = render(<GoalTransferModal open onClose={vi.fn()} />);
    const refetchWithoutTrip = () => {
      mocks.goals = allGoals.filter((goal) => goal.id !== "trip");
      view.rerender(<GoalTransferModal open onClose={vi.fn()} />);
    };
    await user.click(screen.getByRole("tab", { name: "From Account" }));
    await user.selectOptions(source(), "dollars");
    await user.selectOptions(target(), "trip");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    mocks.contribute.mockRejectedValueOnce(new HouseholdActionOfflineError());
    await user.click(submit());
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledWith(expect.objectContaining({ description: "You're offline. Reconnect, then try again." })));
    refetchWithoutTrip();
    expect(target()).toHaveValue("");

    mocks.goals = allGoals;
    view.rerender(<GoalTransferModal open onClose={vi.fn()} />);
    await user.selectOptions(target(), "trip");
    mocks.contribute.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockRejectedValueOnce(new HouseholdActionOfflineError());
    await user.click(submit());
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(2));
    await user.click(submit());
    await waitFor(() => expect(mocks.toast).toHaveBeenCalledTimes(3));
    refetchWithoutTrip();
    expect(target()).toHaveValue("trip");
    expect(submit()).toBeEnabled();
  });

  it("asks for a yes when the server finds that a transfer between goals passes the target", async () => {
    mocks.transfer.mockRejectedValueOnce(Object.assign(new Error("Confirm overfunding to record it anyway."), { status: 409 }));
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
    await user.selectOptions(target(), "holiday");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    await user.click(submit());
    await user.click(await screen.findByRole("checkbox"));
    await user.click(submit());
    await waitFor(() => expect(mocks.transfer).toHaveBeenCalledTimes(2));
    expect(mocks.transfer.mock.calls.map(([request]) => request.confirmOverfund)).toEqual([undefined, true]);
  });

  it("asks again when the amount changes after a yes to going past the target", async () => {
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} sourceGoal={rainyDay as unknown as Goal} />);
    await user.selectOptions(target(), "holiday");
    const amount = screen.getByLabelText("Amount");
    await user.type(amount, "1500");
    await user.click(screen.getByRole("checkbox"));
    expect(submit()).toBeEnabled();
    await user.clear(amount);
    await user.type(amount, "10");
    expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
    await user.clear(amount);
    await user.type(amount, "1600");
    expect(screen.getByRole("checkbox")).not.toBeChecked();
    expect(submit()).toBeDisabled();
  });

  it("drops a target the newly chosen source goal cannot pay", async () => {
    const user = userEvent.setup();
    render(<GoalTransferModal open onClose={vi.fn()} />);
    await user.selectOptions(source(), "rainy");
    await user.selectOptions(target(), "holiday");
    await user.type(screen.getByLabelText("Amount"), "10.55");
    await user.selectOptions(source(), "trip");
    expect(target()).toHaveValue("");
    expect(submit()).toBeDisabled();
    await user.selectOptions(target(), "car");
    await user.click(submit());
    await waitFor(() => expect(mocks.transfer).toHaveBeenCalledOnce());
    expect(mocks.transfer.mock.calls[0][0]).toMatchObject({ fromGoalId: "trip", toGoalId: "car", amount: { amount: "10.55", currency: "USD" } });
  });
});
