import { useEffect } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { HouseholdMemberDto } from "@shared/household-members";
import type { SessionStatus } from "@shared/session-status";
import { SessionProvider, useSession } from "@/contexts/SessionContext";
import { clearCsrfToken } from "@/lib/csrf";
import MembersSection from "../index";

const membersKey = ["householdMembers"];
const owner = { id: "owner", email: "owner@example.test", displayName: "Signed owner" };
const session: SessionStatus = { state: "ready", subject: owner, household: { id: "household", role: "owner" } };
const previousPeer = {
  userId: "previous-peer", name: "Previous household member", email: "previous-peer@example.test",
  role: "member", joinedAt: null,
} satisfies HouseholdMemberDto;
const currentPeer = { userId: "current-peer", name: "Current household member", role: "member", joinedAt: null } satisfies HouseholdMemberDto;
const ownerRow = { userId: owner.id, name: owner.displayName, email: owner.email, role: "owner", joinedAt: null } satisfies HouseholdMemberDto;
const sharedView = {
  id: "shared-view", name: "Recovery view", filter: {}, restricted: false, version: 1,
  createdBy: owner.id, createdAt: "2026-12-20T00:00:00Z", updatedAt: "2026-12-20T00:00:00Z",
};
const success = (data: unknown) => Response.json({ success: true, data });
const failure = (status: number, code: string) => Response.json({
  success: false, error: { code, message: "Synthetic request failure" },
}, { status });

function SignedMembers({ onClient }: { onClient: (client: QueryClient) => void }) {
  const { lifetime } = useSession();
  useEffect(() => {
    if (lifetime) onClient(lifetime.client);
  }, [lifetime, onClient]);
  if (!lifetime) return null;
  return <QueryClientProvider client={lifetime.client}><MembersSection /></QueryClientProvider>;
}

function mountMembers() {
  window.history.replaceState({}, "", "/settings/members");
  const client = Promise.withResolvers<QueryClient>();
  const sessionRefresh = Promise.withResolvers<Response>();
  const warmRead = Promise.withResolvers<Response>();
  const retryRead = Promise.withResolvers<Response>();
  const recoveryRead = Promise.withResolvers<Response>();
  const roleWrite = Promise.withResolvers<Response>();
  const writes: Array<{ method: string; url: string }> = [];
  const rosterRequests: Array<{ subject: string | null; household: string | null }> = [];
  let sessionRequests = 0;
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({ method, url });
      if (method === "PUT" && url === "/api/household/members/previous-peer/role") return roleWrite.promise;
      throw new Error(`Unexpected Members write: ${method} ${url}`);
    }
    switch (url) {
      case "/api/auth/session":
        sessionRequests += 1;
        return sessionRequests === 1 ? success(session) : sessionRefresh.promise;
      case "/api/settings/profile":
        return success({ profile: { id: owner.id } });
      case "/api/household/members": {
        const headers = new Headers(init?.headers);
        rosterRequests.push({ subject: headers.get("x-capital-subject"), household: headers.get("x-capital-household") });
        if (rosterRequests.length === 1) return success({ members: [ownerRow, previousPeer] });
        if (rosterRequests.length === 2) return warmRead.promise;
        return rosterRequests.length === 3 ? retryRead.promise : recoveryRead.promise;
      }
      case "/api/household/invitations":
        return success({ invitations: [] });
      case "/api/accounts":
        return success([]);
      case "/api/categories":
        return success({ categories: [], groups: [] });
      case "/api/settings/saved-views":
        return success([sharedView]);
      case "/api/csrf-token":
        return Response.json({ csrfToken: "fixture-token" });
      default:
        throw new Error(`Unexpected Members read: ${url}`);
    }
  }));
  render(<SessionProvider><SignedMembers onClient={client.resolve} /></SessionProvider>);
  return { client: client.promise, sessionRefresh, warmRead, retryRead, recoveryRead, roleWrite, writes, rosterRequests,
    sessionRequests: () => sessionRequests };
}

function startRosterRefresh(client: QueryClient) {
  act(() => { void client.refetchQueries({ queryKey: membersKey, exact: true }); });
}

function expectRosterWithheld() {
  expect(screen.queryByText(previousPeer.name)).not.toBeInTheDocument();
  expect(screen.queryByText(previousPeer.email)).not.toBeInTheDocument();
  expect(screen.queryByText("No members found in this household.")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Add Member" })).not.toBeInTheDocument();
  expect(screen.queryByRole("combobox", { name: `Change role for ${previousPeer.name}` })).not.toBeInTheDocument();
  expect(screen.queryByRole("heading", { name: "Pending invitations" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "New view" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Delete Recovery view" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Send invitation" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Delete view" })).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Apply Recovery view" })).toBeEnabled();
}

afterEach(() => {
  cleanup();
  clearCsrfToken();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("withdraws the roster and open invite during a delayed session check and recovers only from Retry", async () => {
  const user = userEvent.setup();
  const fixture = mountMembers();
  await screen.findByText(previousPeer.email);
  expect(await screen.findByRole("heading", { name: "Pending invitations" })).toBeInTheDocument();
  expect(await screen.findByRole("button", { name: "Apply Recovery view" })).toBeEnabled();
  const client = await fixture.client;

  await user.click(screen.getByRole("button", { name: "Add Member" }));
  const invite = await screen.findByRole("dialog", { name: "Invite a household member" });
  await user.type(within(invite).getByLabelText("Email address"), "unsent-draft@example.test");
  expect(within(invite).getByRole("button", { name: "Send invitation" })).toBeEnabled();

  startRosterRefresh(client);
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(2));
  await act(async () => fixture.warmRead.resolve(failure(403, "FORBIDDEN")));
  try {
    await waitFor(() => expect(fixture.sessionRequests()).toBe(2));
    await screen.findByText(/could not load members/i);
    expect(client.getQueryData(membersKey)).toEqual([ownerRow, previousPeer]);
    expectRosterWithheld();
    expect(screen.queryByRole("dialog", { name: "Invite a household member" })).not.toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "n" });
    expect(screen.queryByRole("dialog", { name: "Invite a household member" })).not.toBeInTheDocument();
  } finally {
    await act(async () => fixture.sessionRefresh.resolve(success(session)));
  }

  expectRosterWithheld();
  expect(fixture.rosterRequests).toHaveLength(2);
  await user.click(screen.getByRole("button", { name: "Retry", exact: true }));
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(3));
  expect(screen.getByRole("button", { name: "Retry", exact: true })).toBeDisabled();
  expectRosterWithheld();
  await act(async () => fixture.retryRead.resolve(success({ members: [ownerRow, currentPeer] })));

  await screen.findByText(currentPeer.name);
  expect(screen.queryByText(previousPeer.name)).not.toBeInTheDocument();
  expect(screen.queryByText(/could not load members/i)).not.toBeInTheDocument();
  expect(screen.queryByRole("dialog", { name: "Invite a household member" })).not.toBeInTheDocument();
  expect(fixture.rosterRequests).toEqual(Array.from({ length: 3 }, () => ({ subject: owner.id, household: "household" })));
  await user.click(screen.getByRole("button", { name: "Add Member" }));
  expect(within(await screen.findByRole("dialog", { name: "Invite a household member" }))
    .getByLabelText("Email address")).toHaveValue("");
  expect(fixture.writes).toEqual([]);
});

it("latches a malformed 404 through a late rollback and a transient Retry until a fresh roster arrives", async () => {
  const user = userEvent.setup();
  const fixture = mountMembers();
  await screen.findByText(previousPeer.email);
  const client = await fixture.client;

  await user.click(screen.getByRole("combobox", { name: `Change role for ${previousPeer.name}` }));
  await user.click(await screen.findByRole("option", { name: "View Only" }));
  await waitFor(() => expect(fixture.writes).toEqual([{ method: "PUT", url: "/api/household/members/previous-peer/role" }]));
  expect(client.getQueryData<HouseholdMemberDto[]>(membersKey)?.[1]?.role).toBe("view_only");

  await user.click(await screen.findByRole("button", { name: "Delete Recovery view" }));
  expect(await screen.findByRole("alertdialog", { name: /delete.*recovery view/i })).toBeInTheDocument();
  startRosterRefresh(client);
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(2));
  await act(async () => fixture.warmRead.resolve(new Response("<html>Roster unavailable</html>", { status: 404 })));
  await screen.findByText(/could not load members/i);
  expectRosterWithheld();
  expect(screen.queryByRole("alertdialog", { name: /delete.*recovery view/i })).not.toBeInTheDocument();
  expect(fixture.sessionRequests()).toBe(1);

  await act(async () => fixture.roleWrite.resolve(failure(503, "UNAVAILABLE")));
  await waitFor(() => expect(client.isMutating()).toBe(0));
  expect(client.getQueryState(membersKey)?.status).toBe("error");
  expectRosterWithheld();

  await user.click(screen.getByRole("button", { name: "Retry", exact: true }));
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(3));
  await act(async () => fixture.retryRead.resolve(failure(503, "UNAVAILABLE")));
  const retry = screen.getByRole("button", { name: "Retry", exact: true });
  await waitFor(() => expect(retry).toBeEnabled());
  expectRosterWithheld();
  await user.click(retry);
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(4));
  expectRosterWithheld();
  await act(async () => fixture.recoveryRead.resolve(success({ members: [ownerRow, currentPeer] })));
  await screen.findByText(currentPeer.name);
  expect(screen.getByRole("button", { name: "Delete Recovery view" })).toBeEnabled();
  expect(screen.queryByRole("alertdialog", { name: /delete.*recovery view/i })).not.toBeInTheDocument();
  expect(fixture.writes).toEqual([{ method: "PUT", url: "/api/household/members/previous-peer/role" }]);
});

it.each(["network", "503"] as const)("keeps the open invite and roster after a warm %s failure", async (transient) => {
  const user = userEvent.setup();
  const fixture = mountMembers();
  await screen.findByText(previousPeer.email);
  const client = await fixture.client;
  await user.click(screen.getByRole("button", { name: "Add Member" }));
  const modal = await screen.findByRole("dialog", { name: "Invite a household member" });
  await user.type(within(modal).getByLabelText("Email address"), "keep-draft@example.test");
  await user.click(within(modal).getByRole("combobox", { name: "Select role for new member" }));
  await user.click(await screen.findByRole("option", { name: /View Only/ }));

  startRosterRefresh(client);
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(2));
  await act(async () => {
    if (transient === "network") fixture.warmRead.reject(new TypeError("Failed to fetch"));
    else fixture.warmRead.resolve(failure(503, "UNAVAILABLE"));
  });
  const retry = await within(modal).findByRole("button", { name: "Retry", exact: true });
  expect(screen.getByRole("dialog", { name: "Invite a household member" })).toBe(modal);
  expect(screen.getByText(previousPeer.email)).toBeInTheDocument();
  expect(within(modal).getByLabelText("Email address")).toHaveValue("keep-draft@example.test");
  expect(within(modal).getByRole("combobox")).toHaveTextContent("View Only");

  await user.click(retry);
  await waitFor(() => expect(retry).toBeDisabled());
  expect(fixture.rosterRequests).toHaveLength(3);
  expect(within(modal).getByLabelText("Email address")).toHaveValue("keep-draft@example.test");
  await act(async () => fixture.retryRead.resolve(success({ members: [ownerRow, currentPeer] })));

  expect(await screen.findByText(currentPeer.name)).toBeInTheDocument();
  expect(screen.getByRole("dialog", { name: "Invite a household member" })).toBe(modal);
  expect(within(modal).getByLabelText("Email address")).toHaveValue("keep-draft@example.test");
  expect(within(modal).getByRole("combobox")).toHaveTextContent("View Only");
  expect(within(modal).queryByRole("button", { name: "Retry", exact: true })).not.toBeInTheDocument();
  expect(fixture.writes).toEqual([]);
});

it("withdraws an open invite while a malformed 401 replaces the signed session", async () => {
  const user = userEvent.setup();
  const fixture = mountMembers();
  await screen.findByText(previousPeer.email);
  const client = await fixture.client;
  await user.click(screen.getByRole("button", { name: "Add Member" }));
  const invite = await screen.findByRole("dialog", { name: "Invite a household member" });
  await user.type(within(invite).getByLabelText("Email address"), "retired-draft@example.test");

  startRosterRefresh(client);
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(2));
  await act(async () => fixture.warmRead.resolve(new Response("<html>Expired session</html>", { status: 401 })));
  try {
    await waitFor(() => expect(fixture.sessionRequests()).toBe(2));
    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Invite a household member" })).not.toBeInTheDocument();
      expect(screen.queryByText(previousPeer.email)).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add Member" })).not.toBeInTheDocument();
    });
  } finally {
    await act(async () => fixture.sessionRefresh.resolve(success({ state: "anonymous" })));
  }
  expect(fixture.rosterRequests).toHaveLength(2);
  expect(fixture.writes).toEqual([]);
});
