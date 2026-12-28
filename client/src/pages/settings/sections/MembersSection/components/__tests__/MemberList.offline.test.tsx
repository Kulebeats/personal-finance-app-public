import type { ReactNode } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { useRemoveMember, useUpdateMemberRole, type HouseholdMember } from "@/hooks/use-settings";
import { clearCsrfToken } from "@/lib/api";
import { MemberList } from "../MemberList";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { dismiss: vi.fn(), error: vi.fn(), success: vi.fn() }),
}));

const owner: HouseholdMember = { userId: "owner", name: "Harriet Owner", role: "owner", joinedAt: null };
const member: HouseholdMember = { userId: "member", name: "Moses Member", role: "member", joinedAt: null };
const roster = [owner, member];
const rosterKey = ["householdMembers"];
const roleControl = () => screen.getByRole("combobox", { name: "Change role for Moses Member" });
const removeControl = () => screen.getByRole("button", { name: "Remove Moses Member from household" });
const roleWrite = { path: "/api/household/members/member/role", method: "PUT", body: JSON.stringify({ role: "view_only" }) };
const removalWrite = { path: "/api/household/members/member", method: "DELETE", body: undefined };
const csrfResponse = () => Response.json({ csrfToken: "member-test-csrf" });

let client: QueryClient;
let wasOnline: boolean;

function Provider({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function stubTransport(firstCsrf?: Promise<Response>) {
  const writes: Array<{ path: string; method: string; body: BodyInit | null | undefined }> = [];
  const csrf = vi.fn(async () => csrfResponse());
  if (firstCsrf) csrf.mockReturnValueOnce(firstCsrf);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/api/csrf-token" && method === "GET") return csrf();
    if ((path === roleWrite.path && method === "PUT") || (path === removalWrite.path && method === "DELETE")) {
      writes.push({ path, method, body: init?.body });
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
  return { writes, csrf };
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.clearAllMocks();
  client = new QueryClient();
  client.setQueryData(rosterKey, roster);
  client.setQueryData(["profile"], { id: owner.userId });
});

afterEach(() => {
  cleanup();
  client.clear();
  onlineManager.setOnline(wasOnline);
  vi.unstubAllGlobals();
  vi.useRealTimers();
  clearCsrfToken();
});

it("closes the role menu on disconnect, blocks both controls, and requires a fresh role choice after reconnect", async () => {
  const { writes } = stubTransport();
  const user = userEvent.setup();
  render(<MemberList members={roster} currentUserId={owner.userId} />, { wrapper: Provider });
  await user.click(roleControl());
  const oldOption = screen.getByRole("option", { name: "View Only" });

  act(() => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    fireEvent.keyDown(oldOption, { key: "Enter" });
  });
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(client.getMutationCache().getAll()).toEqual([]);
  act(() => { onlineManager.setOnline(false); });
  expect(screen.getByText(/You're offline.*change roles or remove members/i)).toBeVisible();
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(roleControl()).toBeDisabled();
  expect(removeControl()).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(removeControl());
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(client.getQueryData(rosterKey)).toEqual(roster);

  await act(async () => { onlineManager.setOnline(true); });
  expect(roleControl()).toBeEnabled();
  expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  expect(writes).toEqual([]);
  await user.click(roleControl());
  await user.click(screen.getByRole("option", { name: "View Only" }));
  await waitFor(() => expect(writes).toEqual([roleWrite]));
  await waitFor(() => expect(client.getQueryData(rosterKey)).toEqual([owner, { ...member, role: "view_only" }]));
});

it("leaves the roster intact after disconnecting during Undo and allows a fresh online removal", async () => {
  vi.useFakeTimers();
  const { writes } = stubTransport();
  render(<MemberList members={roster} currentUserId={owner.userId} />, { wrapper: Provider });
  const confirm = () => {
    fireEvent.click(removeControl());
    const dialog = screen.getByRole("alertdialog", { name: "Remove Member" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Remove Member" }));
  };
  confirm();
  await act(async () => {
    await vi.advanceTimersByTimeAsync(1000);
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    await vi.advanceTimersByTimeAsync(5000);
  });
  expect(screen.getByText(/Removal cancelled.*access is unchanged/i)).toBeVisible();
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(client.getQueryData(rosterKey)).toEqual(roster);
  expect(writes).toEqual([]);

  confirm();
  await act(async () => { await vi.advanceTimersByTimeAsync(4999); });
  expect(writes).toEqual([]);
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(writes).toEqual([removalWrite]);
  expect(client.getQueryData(rosterKey)).toEqual([owner]);
});

describe.each(["role change", "removal"] as const)("%s at the mutation boundary", (kind) => {
  it("skips offline optimism, rolls back if preparation loses connectivity, and never queues a replay", async () => {
    const heldCsrf = Promise.withResolvers<Response>();
    const { writes, csrf } = stubTransport(heldCsrf.promise);
    const { result } = renderHook(() => ({ role: useUpdateMemberRole(), removal: useRemoveMember() }), { wrapper: Provider });
    const status = () => kind === "role change" ? result.current.role : result.current.removal;
    const submit = () => {
      if (kind === "role change") result.current.role.mutate({ userId: member.userId, role: "view_only" });
      else result.current.removal.mutate(member.userId);
    };
    const updated = kind === "role change" ? [owner, { ...member, role: "view_only" }] : [owner];
    const baselineChanges = client.getQueryState(rosterKey)?.dataUpdateCount;

    act(() => {
      onlineManager.setOnline(false);
      submit();
    });
    await waitFor(() => expect(status().isError).toBe(true));
    expect(status().isPaused).toBe(false);
    expect(client.getQueryState(rosterKey)?.dataUpdateCount).toBe(baselineChanges);
    expect(csrf).not.toHaveBeenCalled();
    await act(async () => { onlineManager.setOnline(true); });
    expect(writes).toEqual([]);

    const cachePreparation = Promise.withResolvers<void>();
    const cancelQueries = vi.spyOn(client, "cancelQueries").mockReturnValueOnce(cachePreparation.promise);
    act(submit);
    await waitFor(() => expect(cancelQueries).toHaveBeenCalledTimes(1));
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      cachePreparation.resolve();
    });
    await waitFor(() => expect(status().isError).toBe(true));
    cancelQueries.mockRestore();
    expect(client.getQueryState(rosterKey)?.dataUpdateCount).toBe(baselineChanges);
    expect(csrf).not.toHaveBeenCalled();
    expect(writes).toEqual([]);

    act(submit);
    await waitFor(() => expect(csrf).toHaveBeenCalledTimes(1));
    expect(client.getQueryData(rosterKey)).toEqual(updated);
    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      heldCsrf.resolve(csrfResponse());
    });
    await waitFor(() => expect(status().isError).toBe(true));
    expect(status().isPaused).toBe(false);
    expect(client.getQueryData(rosterKey)).toEqual(roster);
    expect(writes).toEqual([]);
    expect(toast).toHaveBeenLastCalledWith(expect.stringMatching(/access is unchanged/i));

    act(submit);
    await waitFor(() => expect(status().isSuccess).toBe(true));
    expect(writes).toEqual([kind === "role change" ? roleWrite : removalWrite]);
    expect(client.getQueryData(rosterKey)).toEqual(updated);
  });
});
