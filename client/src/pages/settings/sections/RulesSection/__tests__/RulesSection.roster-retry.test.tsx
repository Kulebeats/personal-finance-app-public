import { useEffect } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { HouseholdMemberDto } from "@shared/household-members";
import type { SessionStatus } from "@shared/session-status";
import { SessionProvider, useSession } from "@/contexts/SessionContext";
import type { Rule } from "@/hooks/use-settings";
import RulesSection from "../index";

const actor = { id: "735d8dc3-3a8c-43a7-a2ec-974544830eac", displayName: "Rules author", email: "actor@example.test" };
const household = { id: "95c95e76-25c1-44ff-a729-ec6b5835b302", role: "owner" } as const;
const session: SessionStatus = { state: "ready", subject: actor, household };
const actorRow = { userId: actor.id, name: actor.displayName, role: "owner", joinedAt: null } satisfies HouseholdMemberDto;
const peer = { userId: "33082848-c0b9-42ee-b54b-8a6b6fc767c0", name: "Previous rule assignee", role: "member", joinedAt: null } satisfies HouseholdMemberDto;
const recoveredPeer = { ...peer, name: "Recovered rule assignee" };
const rosterKey = ["householdMembers"];
const retryName = "Retry loading household members";

const rule = {
  id: "9126c208-1839-490b-aa2a-ea46f31e0690",
  householdId: household.id,
  name: "Assign groceries",
  conditions: [{ type: "merchant_name", operator: "contains", value: "Groceries", enabled: true }],
  conditionLogic: "all",
  actions: [{ type: "set_owner", value: peer.userId, enabled: true }],
  enabled: true,
  priority: 0,
  applyToPast: false,
  createdAt: "2026-12-20T00:00:00Z",
  updatedAt: "2026-12-20T00:00:00Z",
} satisfies Rule;

function SignedRules({ onClient }: { onClient: (client: QueryClient) => void }) {
  const { lifetime } = useSession();
  useEffect(() => {
    if (lifetime) onClient(lifetime.client);
  }, [lifetime, onClient]);
  if (!lifetime) return null;
  return <QueryClientProvider client={lifetime.client}><RulesSection /></QueryClientProvider>;
}

const success = (data: unknown) => Response.json({ success: true, data });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it("retries a refused roster inside the standalone full Rules editor without resetting its draft", async () => {
  window.history.replaceState({}, "", "/settings/rules");
  const user = userEvent.setup();
  const client = Promise.withResolvers<QueryClient>();
  const retry = Promise.withResolvers<Response>();
  const rosterRequests: Array<{ subject: string | null; household: string | null }> = [];
  const writes: string[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const method = init?.method ?? "GET";
    const url = String(input);
    if (method !== "GET") {
      writes.push(`${method} ${url}`);
      throw new Error(`Unexpected write: ${method} ${url}`);
    }
    switch (url) {
      case "/api/auth/session":
        return success(session);
      case "/api/rules":
        return success({ rules: [rule] });
      case "/api/categories":
        return success({ categories: [], groups: [] });
      case "/api/merchants":
        return success({ merchants: [] });
      case "/api/accounts":
      case "/api/goals?includeCompleted=true":
        return success([]);
      case "/api/household/members": {
        const headers = new Headers(init?.headers);
        rosterRequests.push({ subject: headers.get("x-capital-subject"), household: headers.get("x-capital-household") });
        if (rosterRequests.length === 1) return success({ members: [actorRow, peer] });
        if (rosterRequests.length === 2) {
          return Response.json({ success: false, error: { code: "NOT_FOUND", message: "Synthetic roster refusal" } }, { status: 404 });
        }
        return retry.promise;
      }
      default:
        throw new Error(`Unexpected read: ${url}`);
    }
  }));
  render(<SessionProvider><SignedRules onClient={client.resolve} /></SessionProvider>);
  await user.click(await screen.findByRole("button", { name: "Edit rule", exact: true }));
  const dialog = within(await screen.findByRole("dialog", { name: "Edit Rule" }));
  expect(await dialog.findByText(peer.name)).toBeInTheDocument();
  expect(dialog.queryByRole("button", { name: retryName })).not.toBeInTheDocument();
  const name = dialog.getByRole("textbox", { name: "Rule Name" });
  fireEvent.change(name, { target: { value: "My unsaved rule name" } });

  const queryClient = await client.promise;
  act(() => { void queryClient.refetchQueries({ queryKey: rosterKey, exact: true }); });
  const retryButton = await dialog.findByRole("button", { name: retryName });
  const unavailable = dialog.getByText("Selected member unavailable").closest("button");
  if (!unavailable) throw new Error("Missing rule owner control");
  expect(dialog.queryByText(peer.name)).not.toBeInTheDocument();
  expect(name).toHaveValue("My unsaved rule name");
  expect(queryClient.getQueryData(rosterKey)).toEqual([actorRow, peer]);

  await user.click(unavailable);
  expect(await screen.findByRole("option", { name: "Shared (No Owner)" })).toBeInTheDocument();
  expect(screen.queryByRole("option", { name: peer.name })).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.queryByRole("listbox")).not.toBeInTheDocument());

  await user.click(retryButton);
  await waitFor(() => expect(retryButton).toBeDisabled());
  expect(rosterRequests).toHaveLength(3);
  expect(dialog.queryByText(peer.name)).not.toBeInTheDocument();
  expect(dialog.getByText("Selected member unavailable")).toBeInTheDocument();
  expect(name).toHaveValue("My unsaved rule name");

  await act(async () => retry.resolve(success({ members: [actorRow, recoveredPeer] })));
  const recovered = (await dialog.findByText(recoveredPeer.name)).closest("button");
  if (!recovered) throw new Error("Missing recovered rule owner control");
  expect(name).toHaveValue("My unsaved rule name");
  expect(dialog.queryByRole("button", { name: retryName })).not.toBeInTheDocument();
  await user.click(recovered);
  expect(await screen.findByRole("option", { name: recoveredPeer.name })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: actor.displayName })).toBeInTheDocument();
  expect(screen.getByRole("option", { name: "Shared (No Owner)" })).toBeInTheDocument();
  expect(rosterRequests).toEqual(Array.from({ length: 3 }, () => ({ subject: actor.id, household: household.id })));
  expect(writes).toEqual([]);
});
