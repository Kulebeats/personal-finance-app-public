import { MutationCache, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { clearCsrfToken, registerStepUpHandler } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { HouseholdActionOfflineError } from "@/hooks/household-action-online";
import {
  INVITATIONS_QUERY_KEY, useResendInvitation, useRevokeInvitation, type PendingInvitation,
} from "@/hooks/use-household-invitations";
import { useHouseholdMembers, type HouseholdMember } from "@/hooks/use-settings";
import { PendingInvitations } from "../PendingInvitations";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const invitation: PendingInvitation = {
  id: "inv-1", email: "guest@example.test", role: "view_only", invitedBy: "owner",
  expiresAt: "2099-01-01T00:00:00.000Z", createdAt: "2026-11-28T00:00:00.000Z",
};
const renewed = { ...invitation, expiresAt: "2099-01-08T00:00:00.000Z" };
const listPath = "/api/household/invitations";
const rosterPath = "/api/household/members";
const rosterKey = ["householdMembers"] as const;
const revokePath = `${listPath}/${invitation.id}`;
const resendPath = `${revokePath}/resend`;
const noInvitations = "No invitations are waiting.";
const waiting = "Waiting for a connection to load invitations.";
const resendName = "Resend invitation to guest@example.test";
const revokeName = "Revoke invitation to guest@example.test";
const list = (...invitations: PendingInvitation[]) => Response.json({ success: true, data: { invitations } });
const token = (csrfToken: string) => Response.json({ csrfToken });

let client: QueryClient;
let wasOnline: boolean;

const Provider = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;

function mount() {
  return render(<PendingInvitations canManage />, { wrapper: Provider });
}

function transport(
  reads: Array<Response | Promise<Response>>,
  responses: Array<Response | Promise<Response>> = [],
  tokens: Array<Response | Promise<Response>> = [token("invitation-token")],
  rosterReads: Response[] = [],
) {
  const read = vi.fn(async () => {
    const reply = reads.shift();
    if (!reply) throw new Error("Unexpected invitation read");
    return reply;
  });
  const csrf = vi.fn(async () => {
    const reply = tokens.shift();
    if (!reply) throw new Error("Unexpected token request");
    return reply;
  });
  const writes: Array<{ path: string; method: string; csrf: string | null }> = [];
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/api/csrf-token" && method === "GET") return csrf();
    if (path === listPath && method === "GET") return read();
    if (path === rosterPath && method === "GET") {
      const reply = rosterReads.shift();
      if (reply) return reply;
    }
    if ((path === resendPath && method === "POST") || (path === revokePath && method === "DELETE")) {
      writes.push({ path, method, csrf: new Headers(init?.headers).get("x-csrf-token") });
      const reply = responses.shift();
      if (reply) return reply;
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  return { read, csrf, writes, fetcher };
}

function expectNoActions() {
  expect(screen.queryByRole("list", { name: "Pending invitations" })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: resendName })).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: revokeName })).not.toBeInTheDocument();
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  clearCsrfToken();
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity } } });
});

afterEach(() => {
  cleanup();
  client.clear();
  onlineManager.setOnline(wasOnline);
  registerStepUpHandler(null);
  retireOperationLifetime();
  vi.unstubAllGlobals();
  clearCsrfToken();
});

async function submitInvitation(action: "resend" | "revoke") {
  const user = userEvent.setup();
  await user.click(await screen.findByRole("button", { name: action === "resend" ? resendName : revokeName }));
  if (action === "revoke") {
    await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke invitation" }));
  }
}

async function refreshInvitations() {
  await act(async () => { await client.refetchQueries({ queryKey: INVITATIONS_QUERY_KEY }); });
}

async function expectStaleAction(action: "resend" | "revoke") {
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe("error"));
  expect(toast.error).toHaveBeenCalledWith(
    action === "resend" ? "Failed to resend the invitation" : "Failed to revoke the invitation",
    { description: "The invitation could not be verified. Review the current list before trying again." },
  );
}

it.each([
  { action: "revoke", result: "a renewed invitation with the same ID", refreshed: () => list(renewed) },
  { action: "revoke", result: "a refused read", refreshed: () => Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }) },
  { action: "resend", result: "a refused read", refreshed: () => Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 }) },
  { action: "revoke", result: "a removed invitation", refreshed: () => list() },
] as const)("blocks $action after its held token when the refreshed list shows $result", async ({ action, refreshed }) => {
  const first = Promise.withResolvers<Response>();
  const { csrf, writes } = transport([list(invitation), refreshed()], [], [first.promise]);
  mount();
  await submitInvitation(action);
  await waitFor(() => expect(csrf).toHaveBeenCalledOnce());

  await refreshInvitations();
  await act(async () => { first.resolve(token("first-token")); });
  await expectStaleAction(action);
  expect(writes).toEqual([]);
});

it("retires a held revocation when management access disappears even if the row returns before dispatch", async () => {
  const first = Promise.withResolvers<Response>();
  const { csrf, writes } = transport([list(invitation), list()], [new Response(null, { status: 204 })], [first.promise]);
  const { rerender } = mount();
  await submitInvitation("revoke");
  await waitFor(() => expect(csrf).toHaveBeenCalledOnce());

  rerender(<PendingInvitations canManage={false} />);
  expectNoActions();
  expect(client.getQueryState(INVITATIONS_QUERY_KEY)?.status).toBe("success");
  expect(client.getQueryData(INVITATIONS_QUERY_KEY)).toEqual([invitation]);
  rerender(<PendingInvitations canManage />);
  expect(await screen.findByRole("button", { name: revokeName })).toBeEnabled();
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  await act(async () => { first.resolve(token("first-token")); });
  await expectStaleAction("revoke");
  expect(writes).toEqual([]);

  await submitInvitation("revoke");
  expect(await screen.findByText(noInvitations)).toBeVisible();
  expect(writes).toEqual([{ path: revokePath, method: "DELETE", csrf: "first-token" }]);
});

it("retires a held admin resend when that privilege disappears even if it returns before dispatch", async () => {
  const first = Promise.withResolvers<Response>();
  const adminInvitation = { ...invitation, role: "admin" } satisfies PendingInvitation;
  const { read, csrf, writes } = transport(
    [list(adminInvitation), list(adminInvitation)],
    [Response.json({ success: true, data: { invitation: adminInvitation } })],
    [first.promise],
  );
  const { rerender } = render(<PendingInvitations canManage canResendAdminInvitations />, { wrapper: Provider });
  await submitInvitation("resend");
  await waitFor(() => expect(csrf).toHaveBeenCalledOnce());

  rerender(<PendingInvitations canManage />);
  expect(screen.queryByRole("button", { name: resendName })).not.toBeInTheDocument();
  expect(screen.getByText(invitation.email)).toBeVisible();
  expect(client.getQueryData(INVITATIONS_QUERY_KEY)).toEqual([adminInvitation]);
  rerender(<PendingInvitations canManage canResendAdminInvitations />);
  expect(screen.getByRole("button", { name: resendName })).toBeDisabled();
  await act(async () => { first.resolve(token("first-token")); });
  await expectStaleAction("resend");
  expect(writes).toEqual([]);

  await waitFor(() => expect(screen.getByRole("button", { name: resendName })).toBeEnabled());
  await submitInvitation("resend");
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  expect(writes).toEqual([{ path: resendPath, method: "POST", csrf: "first-token" }]);
});

it.each([
  { action: "revoke", inviteRole: "admin", originalRole: "admin", changedRole: null, restoreWhileHeld: false, gate: "CSRF" },
  { action: "resend", inviteRole: "admin", originalRole: "owner", changedRole: "admin", restoreWhileHeld: true, gate: "CSRF" },
  { action: "resend", inviteRole: "view_only", originalRole: "admin", changedRole: "member", restoreWhileHeld: false, gate: "CSRF" },
  { action: "revoke", inviteRole: "view_only", originalRole: "owner", changedRole: "member", restoreWhileHeld: true, gate: "preflight" },
] as const)(
  "retires $action of a $inviteRole invitation on a roster change during $gate (role: $changedRole, early restoration: $restoreWhileHeld)",
  async ({ action, inviteRole, originalRole, changedRole, restoreWhileHeld, gate }) => {
    const subject = "bc96dfec-e95d-4de1-b7ef-9bf5c72fe777";
    const household = "47ae03e5-a7cd-4872-9c61-113d86f930c8";
    activateOperationLifetime(createOperationLifetime({ subject, household }));
    const row = { ...invitation, role: inviteRole };
    const roster = (role: HouseholdMember["role"]) => {
      const actor: HouseholdMember = { userId: subject, name: "Signed manager", role, joinedAt: null };
      const other: HouseholdMember = { userId: "other-member", name: "Other owner", role: "owner", joinedAt: null };
      return Response.json({ success: true, data: { members: role === "owner" ? [actor] : [other, actor] } });
    };
    const denied = changedRole === null
      ? Response.json({ success: false, error: { code: "FORBIDDEN" } }, { status: 403 })
      : roster(changedRole);
    const preflight = Promise.withResolvers<void>();
    const onMutate = vi.fn(async () => { if (gate === "preflight") await preflight.promise; });
    client = new QueryClient({
      defaultOptions: { queries: { staleTime: Infinity } },
      mutationCache: new MutationCache({ onMutate }),
    });
    const csrfReply = Promise.withResolvers<Response>();
    const success = action === "revoke" ? new Response(null, { status: 204 })
      : Response.json({ success: true, data: { invitation: row } });
    const { csrf, writes, fetcher } = transport(
      [list(row), action === "revoke" ? list() : list(row)], [success], [csrfReply.promise],
      [roster(originalRole), denied, roster(originalRole)],
    );
    const rosterQuery = renderHook(() => useHouseholdMembers(), { wrapper: Provider });
    await waitFor(() => expect(rosterQuery.result.current.isSuccess).toBe(true));
    // Keep the last rendered permissions while the real roster query completes.
    render(<PendingInvitations canManage canResendAdminInvitations={originalRole === "owner"} />, { wrapper: Provider });
    await submitInvitation(action);
    if (gate === "preflight") {
      await waitFor(() => expect(onMutate).toHaveBeenCalledOnce());
      expect(csrf).not.toHaveBeenCalled();
    } else {
      await waitFor(() => expect(csrf).toHaveBeenCalledOnce());
    }

    expect(screen.getByRole("button", { name: action === "resend" ? resendName : revokeName })).toBeDisabled();
    const currentRole = () => client.getQueryData<HouseholdMember[]>(rosterKey)
      ?.find(member => member.userId === subject)?.role;
    const refetchRoster = () => client.refetchQueries({ queryKey: rosterKey, exact: true });
    await act(async () => {
      await refetchRoster();
      if (changedRole === null) {
        expect(client.getQueryState(rosterKey)?.error).toMatchObject({ status: 403 });
        expect(currentRole()).toBe(originalRole);
      } else {
        expect(currentRole()).toBe(changedRole);
      }
      expect(client.getQueryData(INVITATIONS_QUERY_KEY)).toEqual([row]);
      if (restoreWhileHeld) {
        await refetchRoster();
        expect(currentRole()).toBe(originalRole);
      }
      csrfReply.resolve(token("roster-token"));
      preflight.resolve();
    });
    await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe("error"));
    if (gate === "preflight") expect(csrf).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
    expect(toast.success).not.toHaveBeenCalled();

    if (!restoreWhileHeld) await act(async () => { await refetchRoster(); });
    expect(currentRole()).toBe(originalRole);
    expect(writes).toEqual([]);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: action === "resend" ? resendName : revokeName })).toBeEnabled());
    await submitInvitation(action);
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    const endpoint = action === "resend" ? resendPath : revokePath;
    expect(writes).toEqual([{ path: endpoint, method: action === "resend" ? "POST" : "DELETE", csrf: "roster-token" }]);
    const signed = fetcher.mock.calls.filter(([path]) => path === rosterPath || path === endpoint);
    expect(signed).toHaveLength(4);
    for (const [, init] of signed) {
      const headers = new Headers(init?.headers);
      expect(headers.get("X-Capital-Subject")).toBe(subject);
      expect(headers.get("X-Capital-Household")).toBe(household);
    }
  },
);

it.each(["resend", "revoke"] as const)("rechecks the invitation before retrying a CSRF-refused %s", async (action) => {
  const replacement = Promise.withResolvers<Response>();
  const refusal = Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 });
  const { csrf, writes } = transport([list(invitation), list(renewed)], [refusal], [token("first-token"), replacement.promise]);
  mount();
  await submitInvitation(action);
  await waitFor(() => expect(csrf).toHaveBeenCalledTimes(2));

  await refreshInvitations();
  await act(async () => { replacement.resolve(token("replacement")); });
  await expectStaleAction(action);
  expect(writes).toEqual([{
    path: action === "resend" ? resendPath : revokePath,
    method: action === "resend" ? "POST" : "DELETE",
    csrf: "first-token",
  }]);
});

it("retries a CSRF-refused revocation when the same invitation is still current", async () => {
  const refusal = Response.json({ error: { code: "CSRF_INVALID" } }, { status: 403 });
  const { writes } = transport(
    [list(invitation), list()],
    [refusal, new Response(null, { status: 204 })],
    [token("first-token"), token("replacement")],
  );
  mount();
  await submitInvitation("revoke");
  expect(await screen.findByText(noInvitations)).toBeVisible();
  expect(writes).toEqual([
    { path: revokePath, method: "DELETE", csrf: "first-token" },
    { path: revokePath, method: "DELETE", csrf: "replacement" },
  ]);
});

it("rechecks a confirmed revocation after step-up if the invitation list has since been refused", async () => {
  const verified = Promise.withResolvers<boolean>();
  const stepUp = vi.fn(() => verified.promise);
  registerStepUpHandler(stepUp);
  const refusal = Response.json({ error: { code: "STEP_UP_REQUIRED" } }, { status: 401 });
  const denied = Response.json({ error: { code: "FORBIDDEN" } }, { status: 403 });
  const { csrf, writes } = transport(
    [list(invitation), denied], [refusal], [token("invitation-token"), token("replacement")],
  );
  mount();
  await submitInvitation("revoke");
  await waitFor(() => expect(stepUp).toHaveBeenCalledOnce());

  await refreshInvitations();
  await act(async () => { verified.resolve(true); });
  await expectStaleAction("revoke");
  expect(csrf).toHaveBeenCalledTimes(2);
  expect(writes).toEqual([{ path: revokePath, method: "DELETE", csrf: "invitation-token" }]);
});

it.each([
  { result: "empty", rows: [] },
  { result: "populated", rows: [invitation] },
])("reports a paused first read and waits for a confirmed $result response", async ({ rows }) => {
  const reply = Promise.withResolvers<Response>();
  const { read, writes } = transport([reply.promise]);
  onlineManager.setOnline(false);
  mount();

  expect(await screen.findByText(waiting)).toHaveAttribute("role", "status");
  expect(client.getQueryState(INVITATIONS_QUERY_KEY)?.fetchStatus).toBe("paused");
  expect(screen.queryByText(noInvitations)).not.toBeInTheDocument();
  expectNoActions();
  expect(read).not.toHaveBeenCalled();

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(read).toHaveBeenCalledOnce());
  expect(await screen.findByText(/Loading invitations/)).toHaveAttribute("role", "status");
  expect(screen.queryByText(noInvitations)).not.toBeInTheDocument();
  await act(async () => { reply.resolve(list(...rows)); });
  if (rows.length === 0) {
    expect(await screen.findByText(noInvitations)).toBeVisible();
    expectNoActions();
  } else {
    expect(await screen.findByText(invitation.email)).toBeVisible();
    expect(screen.getByRole("button", { name: resendName })).toBeEnabled();
    expect(screen.getByRole("button", { name: revokeName })).toBeEnabled();
    expect(screen.queryByText(noInvitations)).not.toBeInTheDocument();
  }
  expect(writes).toEqual([]);
});

it("disables both actions offline, discards revoke confirmation on a brief disconnect, and sends only fresh actions", async () => {
  const { read, writes } = transport(
    [list(invitation), list(invitation), list()],
    [Response.json({ success: true, data: { invitation } }), new Response(null, { status: 204 })],
  );
  const user = userEvent.setup();
  mount();
  const resend = await screen.findByRole("button", { name: resendName });
  act(() => {
    onlineManager.setOnline(false);
    resend.click();
  });
  expect(screen.getByText(/offline.*manage invitations/i)).toBeVisible();
  expect(resend).toBeDisabled();
  expect(screen.getByRole("button", { name: revokeName })).toBeDisabled();
  expect(client.getMutationCache().getAll()).toEqual([]);

  await act(async () => { onlineManager.setOnline(true); });
  await user.click(screen.getByRole("button", { name: revokeName }));
  const stale = within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke invitation" });
  act(() => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    stale.click();
  });
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(writes).toEqual([]);
  expect(read).toHaveBeenCalledOnce();

  await user.click(screen.getByRole("button", { name: resendName }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await waitFor(() => expect(screen.getByRole("button", { name: revokeName })).toBeEnabled());
  await user.click(screen.getByRole("button", { name: revokeName }));
  expect(writes).toEqual([{ path: resendPath, method: "POST", csrf: "invitation-token" }]);
  await user.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Revoke invitation" }));
  expect(await screen.findByText(noInvitations)).toBeVisible();
  expect(writes).toEqual([
    { path: resendPath, method: "POST", csrf: "invitation-token" },
    { path: revokePath, method: "DELETE", csrf: "invitation-token" },
  ]);
});

it("withholds cached invitations and actions after a refusal and retries only the list", async () => {
  const denied = Promise.withResolvers<Response>();
  const retry = Promise.withResolvers<Response>();
  const { read, writes } = transport([list(invitation), denied.promise, retry.promise]);
  mount();
  const oldResend = await screen.findByRole("button", { name: resendName });
  act(() => {
    void client.refetchQueries({ queryKey: INVITATIONS_QUERY_KEY });
    oldResend.click();
  });
  await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  await act(async () => {
    denied.resolve(Response.json({ success: false, error: { code: "FORBIDDEN" } }, { status: 403 }));
  });
  expect(await screen.findByRole("alert")).toHaveTextContent("Could not load invitations.");
  expect(client.getQueryData(INVITATIONS_QUERY_KEY)).toEqual([invitation]);
  expect(screen.queryByText(invitation.email)).not.toBeInTheDocument();
  expect(screen.queryByText(noInvitations)).not.toBeInTheDocument();
  expectNoActions();
  expect(client.getMutationCache().getAll()).toEqual([]);

  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
  expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();
  expectNoActions();
  await act(async () => { retry.resolve(list()); });
  expect(await screen.findByText(noInvitations)).toBeVisible();
  expect(writes).toEqual([]);
});

it.each(["resend", "revoke"] as const)("does not retry a CSRF-refused %s across a disconnect", async (action) => {
  const replacement = Promise.withResolvers<Response>();
  const refused = Response.json({ success: false, error: { code: "CSRF_INVALID" } }, { status: 403 });
  const { csrf, writes } = transport([], [refused], [token("first-token"), replacement.promise]);
  const { result } = renderHook(() => ({ resend: useResendInvitation(), revoke: useRevokeInvitation() }), { wrapper: Provider });
  let outcome!: Promise<unknown>;
  act(() => { outcome = result.current[action].mutateAsync(invitation).catch(error => error); });
  await waitFor(() => expect(csrf).toHaveBeenCalledTimes(2));
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    replacement.resolve(token("replacement"));
    expect(await outcome).toBeInstanceOf(HouseholdActionOfflineError);
  });
  expect(writes).toEqual([{
    path: action === "resend" ? resendPath : revokePath,
    method: action === "resend" ? "POST" : "DELETE",
    csrf: "first-token",
  }]);
  expect(client.getMutationCache().getAll()[0]?.state.isPaused).toBe(false);
});
