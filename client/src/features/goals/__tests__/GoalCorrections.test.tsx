/** J09: taking back a contribution, reopening a goal, and finding an archived goal again. */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GoalContribution } from "@/hooks/useGoals";
import { apiCall } from "@/lib/api";
import { ArchivedGoals } from "../components/ArchivedGoals";
import { ContributionHistoryList } from "../components/ContributionHistoryList";
import { ReopenGoalButton } from "../components/ReopenGoalButton";

vi.mock("@/lib/api", () => ({ apiCall: vi.fn() }));
vi.mock("@/contexts/SettingsContext", () => ({
  useFormatters: () => ({ formatCurrency: (amount: number | string, currency = "ZMW") => `${currency} ${amount}` }),
}));

const GOAL_ID = "synthetic-goal";
const goal = {
  id: GOAL_ID, householdId: "synthetic-household", type: "save_up", goalType: "other", name: "Rainy day", currency: "ZMW",
  targetAmount: { amount: "100.00", currency: "ZMW" }, currentAmount: { amount: "25.00", currency: "ZMW" },
  progressAvailability: "available", status: "on_track", isCompleted: false, isArchived: false,
  startDate: "2026-10-01", createdAt: "2026-10-01", updatedAt: "2026-10-01",
};

function contribution(id: string, amount: string, extra: Partial<GoalContribution> = {}): GoalContribution {
  return { id, goalId: GOAL_ID, amount, date: "2026-10-05", kind: "contribution", createdAt: "2026-10-05", ...extra };
}

function renderWithClient(ui: ReactNode) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  return render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>);
}

const history = (items: GoalContribution[], extra: { canReverse?: boolean; linked?: string[] } = {}) => (
  <ContributionHistoryList
    goalId={GOAL_ID}
    items={items}
    formatCurrency={(amount) => `K${amount}`}
    canReverse={extra.canReverse ?? true}
    linkedTransactionIds={new Set(extra.linked ?? [])}
  />
);

beforeEach(() => { vi.mocked(apiCall).mockReset(); });

describe("ContributionHistoryList", () => {
  it("reverses the chosen contribution once, with the reason, and closes the question", async () => {
    vi.mocked(apiCall).mockResolvedValue({ success: true, data: { goal, correction: { id: "synthetic-correction" } } });
    const user = userEvent.setup();
    renderWithClient(history([contribution("first", "25.00"), contribution("second", "40.00")]));

    await user.click(screen.getByRole("button", { name: /^Reverse contribution of K40 on / }));
    const question = within(await screen.findByRole("alertdialog", { name: "Reverse this contribution?" }));
    expect(question.getByText(/^This takes K40 on .+ back out of the goal's progress\./)).toBeVisible();
    await user.type(question.getByRole("textbox", { name: "Reason (optional)" }), "  Entered twice ");
    await user.click(question.getByRole("button", { name: "Reverse contribution" }));

    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(vi.mocked(apiCall).mock.calls).toEqual([[
      `/goals/${GOAL_ID}/contributions/second/reverse`,
      { method: "POST", body: JSON.stringify({ reason: "Entered twice" }) },
    ]]);
  });

  it("sends nothing when the question is cancelled", async () => {
    const user = userEvent.setup();
    renderWithClient(history([contribution("first", "25.00")]));
    await user.click(screen.getByRole("button", { name: /^Reverse contribution of K25 on / }));
    const question = within(await screen.findByRole("alertdialog"));
    await user.click(question.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(apiCall).not.toHaveBeenCalled();
  });

  it("keeps the question open when the server refuses", async () => {
    vi.mocked(apiCall).mockRejectedValue(Object.assign(new Error("Synthetic refusal"), { status: 409 }));
    const user = userEvent.setup();
    renderWithClient(history([contribution("first", "25.00")]));
    await user.click(screen.getByRole("button", { name: /^Reverse contribution of K25 on / }));
    await user.click(await screen.findByRole("button", { name: "Reverse contribution" }));
    await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: "Reverse contribution" })).toBeEnabled());
    expect(screen.getByRole("alertdialog")).toBeVisible();
  });

  it("offers no second reversal, and none for a correction or a linked transaction", () => {
    renderWithClient(history([
      contribution("reversed", "25.00"),
      contribution("correction", "-25.00", { kind: "correction", correctsContributionId: "reversed" }),
      contribution("linked", "12.00", { transactionId: "linked-transaction" }),
      contribution("cited", "7.00", { transactionId: "cited-transaction" }),
    ], { linked: ["linked-transaction"] }));

    expect(screen.getByText("Reversed")).toBeVisible();
    expect(screen.getByText("Correction")).toBeVisible();
    expect(screen.getAllByRole("button").map((button) => button.getAttribute("aria-label")))
      .toEqual([expect.stringMatching(/^Reverse contribution of K7 on /)]);
  });

  it("offers no reversal while the member may not make one", () => {
    renderWithClient(history([contribution("first", "25.00")], { canReverse: false }));
    expect(screen.getByText("K25")).toBeVisible();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });
});

describe("ReopenGoalButton", () => {
  it("reopens the goal", async () => {
    vi.mocked(apiCall).mockResolvedValue({ success: true, data: goal });
    renderWithClient(<ReopenGoalButton goalId={GOAL_ID} />);
    await userEvent.setup().click(screen.getByRole("button", { name: "Reopen goal" }));
    await waitFor(() => expect(vi.mocked(apiCall).mock.calls).toEqual([[`/goals/${GOAL_ID}/reopen`, { method: "POST" }]]));
  });
});

describe("ArchivedGoals", () => {
  it("reads archived goals only when asked, and opens the one chosen", async () => {
    vi.mocked(apiCall).mockResolvedValue({ success: true, data: [
      goal, { ...goal, id: "archived-goal", name: "Old laptop", isArchived: true, isCompleted: true, status: "completed" },
    ] });
    const onGoalClick = vi.fn();
    const user = userEvent.setup();
    renderWithClient(<ArchivedGoals onGoalClick={onGoalClick} />);
    expect(apiCall).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Show archived goals", expanded: false }));
    await user.click(await screen.findByText("Old laptop"));
    expect(onGoalClick.mock.calls).toEqual([["archived-goal"]]);
    expect(screen.queryByText("Rainy day")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Hide archived goals", expanded: true })).toBeVisible();
  });

  it("says when there are none, and when they could not be read", async () => {
    vi.mocked(apiCall).mockRejectedValueOnce(Object.assign(new Error("Synthetic failure"), { status: 503 }))
      .mockResolvedValue({ success: true, data: [goal] });
    const user = userEvent.setup();
    renderWithClient(<ArchivedGoals onGoalClick={vi.fn()} />);
    await user.click(screen.getByRole("button", { name: "Show archived goals" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Archived goals could not be loaded.");
    await user.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByText("No archived goals.")).toBeVisible();
  });
});
