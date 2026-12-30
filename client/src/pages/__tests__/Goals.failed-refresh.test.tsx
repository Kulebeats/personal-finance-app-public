/** A failed refresh keeps the goals already read, and an open form, on the page (NEW-37). */
import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import Goals from "@/pages/Goals";
import { useGoalsData } from "@/features/goals/hooks/useGoalsData";
import { goalKeys } from "@/hooks/useGoals";

vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: ReactNode }) => <div>{children}</div> }));
vi.mock("@/features/goals/components/GoalList", () => ({
  GoalList: () => <ul>{useGoalsData().saveUpGoals.map(goal => <li key={goal.id}>{goal.name}</li>)}</ul>,
}));
vi.mock("@/features/goals/components/GoalCreationWizard", () => ({
  GoalCreationWizard: ({ open }: { open: boolean }) => (open ? <input aria-label="Goal name" /> : null),
}));
vi.mock("@/features/goals/components/GoalTransferModal", () => ({ GoalTransferModal: () => null }));
vi.mock("@/features/goals/components/GoalAccountsModal", () => ({ GoalAccountsModal: () => null }));
vi.mock("@/features/goals/components/GoalDetailModal", () => ({ GoalDetailModal: () => null }));

const goal = {
  id: "11111111-1111-4111-8111-000000000001", householdId: "synthetic-household", name: "Rainy day", type: "save_up",
  goalType: "emergency_fund", currency: "ZMW", progressAvailability: "available", status: "on_track", isCompleted: false,
  isArchived: false, priority: 0, currentAmount: { amount: "25.00", currency: "ZMW" }, targetAmount: { amount: "100.00", currency: "ZMW" },
  startDate: "2026-01-01", createdAt: "2026-01-01", updatedAt: "2026-01-01",
};
const saved = () => Response.json({ success: true, data: [goal] });
const refused = (status: number) => Response.json({ success: false, error: { code: "SYNTHETIC" } }, { status });

/** Opens the page with one goal; each later read answers with the next reply. */
async function openGoals(...replies: Response[]) {
  const answers = [saved(), ...replies];
  vi.stubGlobal("fetch", async () => {
    const answer = answers.shift();
    if (!answer) throw new Error("Unexpected request");
    return answer;
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const open = () => render(<QueryClientProvider client={client}><Goals /></QueryClientProvider>);
  const page = open();
  expect(await screen.findByText("Rainy day")).toBeVisible();
  return {
    refresh: () => act(async () => { await client.invalidateQueries({ queryKey: goalKeys.all }); }),
    lastRead: () => client.getQueryState(goalKeys.list({ includeArchived: false, includeCompleted: true })),
    /** Leaves the page and comes back to the same cached list. */
    reopen: () => { page.unmount(); open(); },
  };
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it("keeps the goals and a form being filled in, says they may be old, and recovers on Try again", async () => {
  const user = userEvent.setup();
  const { refresh } = await openGoals(refused(503), saved());
  await user.click(screen.getByRole("button", { name: "New Goal" }));
  await user.type(screen.getByLabelText("Goal name"), "School fees");

  await refresh();

  expect(await screen.findByRole("alert")).toHaveTextContent("could not be refreshed");
  expect(screen.getByText("Rainy day")).toBeVisible();
  expect(screen.getByLabelText("Goal name")).toHaveValue("School fees");

  await user.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
  expect(screen.getByLabelText("Goal name")).toHaveValue("School fees");
});

it.each([401, 403, 404])("hides the goals after a %s, and a later network failure does not bring them back", async status => {
  const { refresh, lastRead, reopen } = await openGoals(refused(status), refused(503), refused(503), saved());

  await refresh();
  expect(await screen.findByText("Failed to load goals")).toBeVisible();
  expect(screen.queryByText("Rainy day")).not.toBeInTheDocument();

  await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(lastRead()).toMatchObject({ fetchStatus: "idle", error: { status: 503 }, errorUpdateCount: 2 }));
  expect(screen.queryByText("Rainy day")).not.toBeInTheDocument();

  reopen();
  await waitFor(() => expect(lastRead()).toMatchObject({ fetchStatus: "idle", errorUpdateCount: 3 }));
  expect(screen.queryByText("Rainy day")).not.toBeInTheDocument();

  await refresh();
  expect(await screen.findByText("Rainy day")).toBeVisible();
});
