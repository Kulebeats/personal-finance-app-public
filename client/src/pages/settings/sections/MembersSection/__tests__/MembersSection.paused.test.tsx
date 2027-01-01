import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { HouseholdMemberDto } from "@shared/household-members";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import MembersSection from "../index";

const rosterKey = ["householdMembers"] as const;
const emptyCopy = "No members found in this household.";
const waitingCopy = "Waiting for a connection to load members.";
const owner: HouseholdMemberDto = {
  userId: "11111111-1111-4111-8111-111111111111", name: "Household owner", role: "owner", joinedAt: null,
};
const peer: HouseholdMemberDto = {
  userId: "22222222-2222-4222-8222-222222222222", name: "Confirmed housemate", role: "member", joinedAt: null,
};
const household = "33333333-3333-4333-8333-333333333333";
const roster = [owner, peer];

const online = (value: boolean) => act(() => { onlineManager.setOnline(value); });
const success = (data: unknown) => Response.json({ success: true, data });

let wasOnline: boolean;
let client: QueryClient;

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  online(true);
  activateOperationLifetime(createOperationLifetime({ subject: owner.userId, household }));
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  online(wasOnline);
  vi.unstubAllGlobals();
});

function mount(read: (headers: Headers) => Promise<Response>, refetchOnReconnect = true) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity, refetchOnReconnect } } });
  client.setQueryData(["profile"], { id: owner.userId });
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (init?.method && init.method !== "GET") throw new Error(`Unexpected write to ${path}`);
    switch (path) {
      case "/api/household/members":
        return read(new Headers(init?.headers));
      case "/api/household/invitations":
        return success({ invitations: [] });
      case "/api/accounts":
      case "/api/settings/saved-views":
        return success([]);
      case "/api/categories":
        return success({ categories: [], groups: [] });
      default:
        throw new Error(`Unexpected read from ${path}`);
    }
  }));
  render(<QueryClientProvider client={client}><MembersSection /></QueryClientProvider>);
}

it("waits for the first roster and shows empty only after a confirmed empty response", async () => {
  online(false);
  const pending = Promise.withResolvers<Response>();
  const read = vi.fn<(headers: Headers) => Promise<Response>>().mockReturnValueOnce(pending.promise);
  mount(read);

  await waitFor(() => expect(client.getQueryState(rosterKey)).toMatchObject({ status: "pending", fetchStatus: "paused" }));
  expect(screen.getByText(waitingCopy)).toHaveAttribute("role", "status");
  expect(screen.queryByText(emptyCopy)).not.toBeInTheDocument();
  expect(read).not.toHaveBeenCalled();

  online(true);
  await waitFor(() => expect(read).toHaveBeenCalledTimes(1));
  expect(screen.queryByText(emptyCopy)).not.toBeInTheDocument();
  await act(async () => { pending.resolve(success({ members: [] })); });
  expect(await screen.findByText(emptyCopy)).toBeInTheDocument();
  expect(screen.queryByText(waitingCopy)).not.toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(1);
  const [[headers]] = read.mock.calls;
  expect(headers.get("x-capital-subject")).toBe(owner.userId);
  expect(headers.get("x-capital-household")).toBe(household);
});

it("keeps the warm roster and invite draft, blocks offline Retry, and coalesces repeated online Retry clicks", async () => {
  const recovery = Promise.withResolvers<Response>();
  const read = vi.fn<(headers: Headers) => Promise<Response>>()
    .mockResolvedValueOnce(success({ members: roster }))
    .mockResolvedValueOnce(Response.json({ success: false, error: { code: "UNAVAILABLE" } }, { status: 503 }))
    .mockReturnValueOnce(recovery.promise);
  mount(read, false);

  expect(await screen.findByText(peer.name)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Add Member" }));
  const modal = within(await screen.findByRole("dialog", { name: "Invite a household member" }));
  const email = modal.getByLabelText("Email address");
  fireEvent.change(email, { target: { value: "keep-this-draft@example.test" } });
  await act(async () => { await client.refetchQueries({ queryKey: rosterKey, exact: true }); });
  const retry = await modal.findByRole("button", { name: "Retry" });
  expect(modal.getByRole("alert")).toHaveTextContent("Could not load members.");
  expect(retry).toBeEnabled();
  expect(screen.getByText(peer.name)).toBeInTheDocument();
  expect(read).toHaveBeenCalledTimes(2);

  act(() => {
    onlineManager.setOnline(false);
    fireEvent.click(retry);
  });
  expect(retry).toBeDisabled();
  fireEvent.click(retry);
  expect(client.getQueryState(rosterKey)?.fetchStatus).toBe("idle");
  expect(read).toHaveBeenCalledTimes(2);
  online(true);
  expect(retry).toBeEnabled();
  expect(read).toHaveBeenCalledTimes(2);

  act(() => {
    fireEvent.click(retry);
    fireEvent.click(retry);
  });
  await waitFor(() => expect(retry).toBeDisabled());
  expect(read).toHaveBeenCalledTimes(3);
  expect(email).toHaveValue("keep-this-draft@example.test");
  await act(async () => { recovery.resolve(success({ members: roster })); });
  await waitFor(() => expect(modal.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument());
  expect(email).toHaveValue("keep-this-draft@example.test");
  fireEvent.click(modal.getByRole("button", { name: "Close" }));
  expect(await screen.findByRole("combobox", { name: `Change role for ${peer.name}` })).toBeEnabled();
  expect(read).toHaveBeenCalledTimes(3);
});
