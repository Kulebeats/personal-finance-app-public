import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { Route, Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { SessionBoundary } from "@/components/session/SessionBoundary";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SessionProvider } from "@/contexts/SessionContext";
import type { GoalWire } from "@/features/goals/goalMoney";
import type { GoalWithProgress, GoalsSummaryResponse } from "@/hooks/useGoals";
import { clearCsrfToken, type Account } from "@/lib/api";
import { retireOperationLifetime } from "@/lib/operation-lifetime";
import Goals from "@/pages/Goals";

vi.mock("@/components/Layout", () => ({ default: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock("@/features/goals/components/GoalAccountsModal", () => ({ GoalAccountsModal: () => null }));
vi.mock("@/features/goals/components/GoalCreationWizard", () => ({ GoalCreationWizard: () => null }));
vi.mock("@/features/goals/components/GoalContributionModal", () => ({ GoalContributionModal: () => null }));
vi.mock("@/features/goals/components/GoalTransactionLinkModal", () => ({ GoalTransactionLinkModal: () => null }));
vi.mock("@/features/goals/components/GoalTransferModal", () => ({ GoalTransferModal: () => null }));

const ids = {
  subject: "11111111-1111-4111-8111-111111111111",
  household: "22222222-2222-4222-8222-222222222222",
  account: "33333333-3333-4333-8333-333333333333",
  goal: "44444444-4444-4444-8444-444444444444",
};
const session = {
  state: "ready",
  subject: { id: ids.subject, email: "synthetic@example.invalid", displayName: "Synthetic" },
  household: { id: ids.household, role: "member" },
};
const money = (amount: string) => ({ amount, currency: "USD" });
const account: Account = {
  id: ids.account, householdId: ids.household, name: "Synthetic brokerage", type: "investment",
  balance: "125.25", initialBalance: "125.25", currency: "USD", isAsset: true,
  isPrivate: false, isHidden: false, isArchived: false, displayOrder: 0,
  createdAt: "2026-10-01", updatedAt: "2026-10-01",
};
const original: GoalWire<GoalWithProgress> = {
  id: ids.goal, householdId: ids.household, name: "Retirement", type: "investment", goalType: "retirement",
  linkedAccountId: ids.account, progressSource: "holdings", progressAvailability: "available", currency: "USD",
  currentAmount: money("125.25"), targetAmount: money("500.00"), percentComplete: 25, remaining: 374.75,
  isArchived: false, isCompleted: false, status: "on_track",
  startDate: "2026-10-01", createdAt: "2026-10-01", updatedAt: "2026-10-01",
};
const updated = { ...original, currentAmount: money("150.25"), targetAmount: money("725.50") };
const summary: GoalsSummaryResponse = {
  saveUp: { total: 0, onTrack: 0, behind: 0, atRisk: 0, completed: 0, totalSaved: money("0"), totalTarget: money("0"), overallProgress: 0 },
  payDown: { total: 0, totalDebt: money("0"), totalPaid: money("0"), projectedInterest: money("0"), onTrack: 0, behind: 0 },
  recentActivity: [],
  upcomingMilestones: [],
};

const detailPath = "/api/goals/" + ids.goal;
const sessionPath = "/api/auth/session";
const ok = (data: unknown) => Response.json({ success: true, data });
const failure = (status: number, code: string) => Response.json({
  success: false, error: { code, message: "Synthetic goal detail read failure." },
}, { status });

function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(settle => { resolve = settle; });
  return { promise, resolve };
}

function mount() {
  const location = memoryLocation({ path: "/goals/" + ids.goal });
  return render(
    <Router hook={location.hook} searchHook={location.searchHook}>
      <TooltipProvider>
        <SessionProvider>
          <SessionBoundary>
            <Route path="/goals/:id" component={Goals} />
          </SessionBoundary>
        </SessionProvider>
      </TooltipProvider>
    </Router>,
  );
}

afterEach(() => {
  cleanup();
  retireOperationLifetime();
  clearCsrfToken();
  vi.unstubAllGlobals();
});

it.each([
  { status: 500, code: "INTERNAL_ERROR" },
  { status: 403, code: "FORBIDDEN" },
])("withdraws a warm linked goal after the post-save detail read returns $status", async ({ status, code }) => {
  const user = userEvent.setup();
  const refresh = deferredResponse();
  const sessionRecheck = deferredResponse();
  const recovery = deferredResponse();
  const requests: Array<{ path: string; method: string }> = [];
  const count = (path: string, method = "GET") => requests.filter(request => request.path === path && request.method === method).length;
  let saved = false;
  let nextDetail = refresh.promise;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const { pathname: path } = url;
    const method = init?.method ?? "GET";
    requests.push({ path, method });
    if (path === sessionPath) return count(sessionPath) === 1 ? ok(session) : sessionRecheck.promise;
    if (path === "/api/csrf-token") return Response.json({ csrfToken: "synthetic-goal-edit" });
    if (path === "/api/settings/display") return ok({ settings: {
      userId: ids.subject, currency: "ZMW", theme: "light", timezone: "Africa/Lusaka", numberFormat: "US",
      dateFormat: "MM/DD/YYYY", firstDayOfWeek: "Sunday", viewMode: "comfortable",
    } });
    if (path === "/api/household/general") return ok({ household: {
      id: ids.household, name: "Synthetic household", currency: "ZMW", timeZone: "Africa/Lusaka",
    } });
    if (path === "/api/accounts") return ok([account]);
    if (path === "/api/goals") {
      return ok(url.searchParams.get("type") === "pay_down" ? [] : [saved ? updated : original]);
    }
    if (path === "/api/goals/summary") return ok(summary);
    if (path === "/api/goals/available-funds" || path.startsWith(detailPath + "/")) return ok([]);
    if (path === detailPath && method === "PUT") {
      const headers = new Headers(init?.headers);
      expect(headers.get("x-capital-subject")).toBe(ids.subject);
      expect(headers.get("x-capital-household")).toBe(ids.household);
      expect(headers.get("x-csrf-token")).toBe("synthetic-goal-edit");
      expect(JSON.parse(String(init?.body))).toMatchObject({
        linkedAccountId: ids.account, targetAmount: money("725.5"),
      });
      saved = true;
      return ok(updated);
    }
    if (path === detailPath && method === "GET") return count(detailPath) === 1 ? ok(original) : nextDetail;
    throw new Error("Unexpected goal workflow request: " + method + " " + path);
  }));

  const view = mount();
  try {
    const detail = within(await screen.findByRole("dialog", { name: /^Goal details$/ }));
    expect(await detail.findByText("$125.25", { exact: true })).toBeVisible();
    expect(detail.getByText("$500.00", { exact: true })).toBeVisible();
    await user.click(detail.getByRole("button", { name: /^Edit goal$/ }));
    const edit = within(await screen.findByRole("dialog", { name: /^Edit goal$/ }));
    const target = edit.getByRole("spinbutton", { name: /^Target amount$/ });
    await user.clear(target);
    await user.type(target, "725.5");
    const listReadsBeforeSave = count("/api/goals");
    const summaryReadsBeforeSave = count("/api/goals/summary");
    await user.click(edit.getByRole("button", { name: "Save changes" }));

    await waitFor(() => {
      expect(count(detailPath, "PUT")).toBe(1);
      expect(count(detailPath)).toBe(2);
      expect(count("/api/goals")).toBeGreaterThan(listReadsBeforeSave);
      expect(count("/api/goals/summary")).toBeGreaterThan(summaryReadsBeforeSave);
      expect(screen.queryByRole("dialog", { name: /^Edit goal$/ })).not.toBeInTheDocument();
    });

    await act(async () => { refresh.resolve(failure(status, code)); });
    if (status === 403) await waitFor(() => expect(count(sessionPath)).toBe(2));
    expect(await detail.findByRole("alert")).toHaveTextContent("Unable to load goal details");
    expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();
    expect(detail.queryByText("$500.00", { exact: true })).not.toBeInTheDocument();
    expect(detail.queryByRole("button", { name: /^Edit goal$/ })).not.toBeInTheDocument();

    if (status === 403) {
      await act(async () => { sessionRecheck.resolve(ok(session)); });
    }
    nextDetail = recovery.promise;
    await user.click(detail.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(count(detailPath)).toBe(3));
    expect(detail.queryByText("$125.25", { exact: true })).not.toBeInTheDocument();
    await act(async () => { recovery.resolve(ok(updated)); });
    expect(await detail.findByText("$150.25", { exact: true })).toBeVisible();
    expect(detail.getByText("$725.50", { exact: true })).toBeVisible();
    expect(detail.queryByRole("alert")).not.toBeInTheDocument();
    expect(count(detailPath, "PUT")).toBe(1);
  } finally {
    view.unmount();
    refresh.resolve(failure(status, code));
    sessionRecheck.resolve(ok(session));
    recovery.resolve(ok(updated));
  }
});
