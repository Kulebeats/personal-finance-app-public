import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { HouseholdMember } from "@/hooks/use-settings";
import MembersSection from "../index";

/**
 * AH-13: a failed initial membership load is not "no members". The section
 * shows a retryable error, and only a successful empty answer shows the empty
 * list. MemberList is real here; the sibling cards with their own data hooks
 * are stubbed.
 */
interface MembersQuery {
  data: HouseholdMember[] | undefined;
  isLoading: boolean;
  isError: boolean;
  error: Error | null;
  refetch: () => Promise<unknown>;
}

const { query } = vi.hoisted(() => ({ query: { current: null as unknown as MembersQuery } }));
vi.mock("@/hooks/use-settings", () => ({
  useHouseholdMembers: () => query.current,
  useProfile: () => ({ data: { id: "user-1" } }),
  useUpdateMemberRole: () => ({ mutate: vi.fn(), isPending: false }),
  useRemoveMember: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("../components/LeaveHouseholdButton", () => ({ LeaveHouseholdButton: () => null }));
vi.mock("../components/PendingInvitations", () => ({ PendingInvitations: () => null }));
vi.mock("../components/AddMemberDialog", () => ({ AddMemberDialog: () => null }));
vi.mock("@/features/settings/saved-views/SharedViewsCard", () => ({ SharedViewsCard: () => null }));

const EMPTY_COPY = /no members found in this household/i;

describe("Members section load failure (AH-13)", () => {
  const refetch = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    refetch.mockClear();
    query.current = { data: undefined, isLoading: false, isError: false, error: null, refetch };
  });

  it("shows a retryable error, not an empty list, when the first load fails", async () => {
    query.current = { ...query.current, isError: true, error: new Error("network down") };
    render(<MembersSection />);

    expect(screen.getByRole("alert")).toHaveTextContent(/could not load members/i);
    expect(screen.queryByText(EMPTY_COPY)).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole("button", { name: /retry/i }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it("still shows the empty list for a successful answer with no members", () => {
    query.current = { ...query.current, data: [] };
    render(<MembersSection />);

    expect(screen.getByText(EMPTY_COPY)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });
});
