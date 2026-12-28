import type { ReactNode } from "react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { captureInvitationAuthority, InvitationAuthorityChangedError } from "@/hooks/invitation-authority";
import { useInviteMember } from "@/hooks/use-household-membership";
import { useHouseholdMembers, useProfile } from "@/hooks/use-settings";
import { clearCsrfToken, registerStepUpHandler } from "@/lib/api";
import { activateOperationLifetime, captureOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { AddMemberDialog } from "../AddMemberDialog";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const invitePath = "/api/household/invite";
const membersKey = ["householdMembers"];
const profileKey = ["profile"];
const actor = { subject: "fixture-owner", household: "fixture-household" };
const owner = { userId: actor.subject, role: "owner", name: "Fixture owner", joinedAt: null };
const email = "partner@example.test";
const token = (csrfToken: string) => Response.json({ csrfToken });
const roster = (...members: unknown[]) => Response.json({ success: true, data: { members } });
const profileResponse = (id: string) => Response.json({ success: true, data: { profile: { id } } });
const created = () => Response.json({ success: true, data: { invitation: { id: "fixture-invite" } } });
const refused = (status: number, code: string) => Response.json({ success: false, error: { code } }, { status });

let client: QueryClient;
let wasOnline: boolean;

function Provider({ children }: { children: ReactNode }) {
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>;
}

function ManagedInvite() {
  const { data } = useHouseholdMembers();
  const role = data?.find(member => member.userId === actor.subject)?.role;
  return role === "owner" || role === "admin"
    ? <AddMemberDialog key={role} canInviteAdmin={role === "owner"} />
    : null;
}

function mountManaged() {
  client.removeQueries({ queryKey: membersKey, exact: true });
  return render(<ManagedInvite />, { wrapper: Provider });
}

function nextInviteSettlement() {
  const settled = Promise.withResolvers<void>();
  const unsubscribe = client.getMutationCache().subscribe((event) => {
    if (event.type !== "updated") return;
    const status = event.mutation.state.status;
    if (status === "success" || status === "error") {
      unsubscribe();
      settled.resolve();
    }
  });
  return settled.promise;
}

function transport({
  tokens = [token("invite-token")],
  responses = [],
  members = [],
  profiles = [],
}: {
  tokens?: Array<Response | Promise<Response>>;
  responses?: Array<Response | Promise<Response>>;
  members?: Response[];
  profiles?: Response[];
} = {}) {
  const nextToken = vi.fn(async () => {
    const reply = tokens.shift();
    if (!reply) throw new Error("Unexpected token read");
    return reply;
  });
  const writes: Array<{ body: unknown; subject: string | null; household: string | null; csrf: string | null }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (path === "/api/csrf-token" && method === "GET") return nextToken();
    if (path === "/api/household/members" && method === "GET") {
      const reply = members.shift();
      if (reply) return reply;
    }
    if (path === "/api/settings/profile" && method === "GET") {
      const reply = profiles.shift();
      if (reply) return reply;
    }
    if (path === invitePath && method === "POST") {
      const headers = new Headers(init?.headers);
      writes.push({
        body: JSON.parse(String(init?.body)),
        subject: headers.get("x-capital-subject"),
        household: headers.get("x-capital-household"),
        csrf: headers.get("x-csrf-token"),
      });
      const reply = responses.shift();
      if (reply) return reply;
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
  return { nextToken, writes };
}

const send = () => screen.getByRole("button", { name: "Send invitation" });
const address = () => screen.getByLabelText("Email address");

async function openDraft(user: ReturnType<typeof userEvent.setup>, draft = email) {
  await user.click(await screen.findByRole("button", { name: "Add Member" }));
  await user.type(address(), draft);
}

async function chooseAdmin(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByLabelText("Select role for new member"));
  await user.click(within(screen.getByRole("listbox")).getByText(/^Admin -/));
}

function expectedWrite(address = email, role = "member", csrf = "invite-token") {
  return { body: { email: address, role }, subject: actor.subject, household: actor.household, csrf };
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime(actor));
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(membersKey, [owner]);
  client.setQueryData(profileKey, { id: actor.subject });
});

afterEach(() => {
  cleanup();
  client.clear();
  retireOperationLifetime();
  registerStepUpHandler(null);
  onlineManager.setOnline(wasOnline);
  vi.unstubAllGlobals();
  clearCsrfToken();
});

it("keeps the draft offline and blocks a held send through reconnect until a fresh Send", async () => {
  const held = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({ tokens: [held.promise], responses: [created()] });
  const user = userEvent.setup();
  render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  act(() => { onlineManager.setOnline(false); });
  await openDraft(user);
  expect(screen.getByRole("status")).toHaveTextContent(/offline.*reconnect/i);
  expect(send()).toBeDisabled();
  fireEvent.click(send());
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(nextToken).not.toHaveBeenCalled();

  await act(async () => { onlineManager.setOnline(true); });
  expect(address()).toHaveValue(email);
  expect(writes).toEqual([]);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    held.resolve(token("invite-token"));
  });
  await waitFor(() => expect(send()).toBeEnabled());
  expect(address()).toHaveValue(email);
  expect(writes).toEqual([]);
  expect(toast.error).toHaveBeenCalledWith("Failed to send the invitation", {
    description: "Reconnect and choose Send invitation again.",
  });
  await user.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(writes).toEqual([expectedWrite()]);
});

it.each(["a refused roster", "a loss of manager role"] as const)("retires a held send when %s unmounts the dialog", async (change) => {
  const held = Promise.withResolvers<Response>();
  const nextRoster = change === "a refused roster" ? refused(403, "FORBIDDEN") : roster({ ...owner, role: "member" });
  const { nextToken, writes } = transport({
    tokens: [held.promise], responses: [created()], members: [roster(owner), nextRoster, roster(owner)],
  });
  const user = userEvent.setup();
  mountManaged();
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());
  await act(async () => { await client.refetchQueries({ queryKey: membersKey }); });
  await waitFor(() => {
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add Member" })).not.toBeInTheDocument();
  });

  await act(async () => { await client.refetchQueries({ queryKey: membersKey }); });
  expect(await screen.findByRole("button", { name: "Add Member" })).toBeEnabled();
  await act(async () => { held.resolve(token("invite-token")); });
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe("error"));
  expect(writes).toEqual([]);
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(writes).toEqual([expectedWrite()]);
});

it.each([
  { name: "a cached roster refusal", next: () => refused(403, "FORBIDDEN"), inviteAdmin: false },
  { name: "a cached owner demotion", next: () => roster({ ...owner, role: "admin" }), inviteAdmin: true },
])("blocks the held request on $name before the roster observer commits", async ({ next, inviteAdmin }) => {
  const held = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({ tokens: [held.promise], responses: [created()], members: [roster(owner), next()] });
  const user = userEvent.setup();
  mountManaged();
  await openDraft(user);
  if (inviteAdmin) await chooseAdmin(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());

  const settled = nextInviteSettlement();
  await act(async () => {
    await client.refetchQueries({ queryKey: membersKey, exact: true });
    held.resolve(token("invite-token"));
    await settled;
  });
  expect(client.getMutationCache().getAll()[0]?.state.error).toBeInstanceOf(InvitationAuthorityChangedError);
  expect(writes).toEqual([]);
});

it("keeps the last accepted authority through a transient roster read failure", async () => {
  const held = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({
    tokens: [held.promise], responses: [created()], members: [roster(owner), refused(503, "UNAVAILABLE")],
  });
  const user = userEvent.setup();
  mountManaged();
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());

  const settled = nextInviteSettlement();
  await act(async () => {
    await client.refetchQueries({ queryKey: membersKey, exact: true });
    held.resolve(token("invite-token"));
    await settled;
  });
  expect(writes).toEqual([expectedWrite()]);
});

it.each(["roster", "profile"] as const)("does not revive a held invite when its cached %s authority returns", async (source) => {
  const held = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({ tokens: [held.promise] });
  const { result } = renderHook(() => useInviteMember(), { wrapper: Provider });
  let outcome!: Promise<unknown>;
  act(() => { outcome = result.current.mutateAsync({ email, role: "member" }).catch(error => error); });
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());

  await act(async () => {
    if (source === "roster") {
      client.removeQueries({ queryKey: membersKey, exact: true });
      client.setQueryData(membersKey, [owner]);
    } else {
      client.setQueryData(profileKey, { id: "another-member" });
      client.setQueryData(profileKey, { id: actor.subject });
    }
    held.resolve(token("invite-token"));
    expect(await outcome).toBeInstanceOf(InvitationAuthorityChangedError);
  });
  expect(writes).toEqual([]);
});

it.each([
  { name: "a different subject", reply: () => profileResponse("another-member"), error: { authorityWithheld: true } },
  { name: "a missing profile", reply: () => Response.json({ success: true, data: {} }), error: { authorityWithheld: true } },
  { name: "a denied profile read", reply: () => refused(403, "FORBIDDEN"), error: { status: 403 } },
])("retires a held invite after the profile GET returns $name and later recovers", async ({ reply, error }) => {
  const held = Promise.withResolvers<Response>();
  const cached = client.getQueryData(profileKey);
  const { nextToken, writes } = transport({
    tokens: [held.promise], responses: [created()], profiles: [reply(), profileResponse(actor.subject)],
  });
  renderHook(() => useProfile(), { wrapper: Provider });
  const user = userEvent.setup();
  render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());

  await act(async () => { await client.refetchQueries({ queryKey: profileKey, exact: true }); });
  expect(client.getQueryState(profileKey)?.error).toMatchObject(error);
  expect(client.getQueryData(profileKey)).toBe(cached);
  for (const role of ["member", null] as const) {
    const authority = captureInvitationAuthority(client, captureOperationLifetime(), role, true);
    try {
      expect(() => authority.assertCurrent()).toThrow(InvitationAuthorityChangedError);
    } finally {
      authority.dispose();
    }
  }

  await act(async () => { await client.refetchQueries({ queryKey: profileKey, exact: true }); });
  expect(client.getQueryState(profileKey)?.status).toBe("success");
  expect(client.getQueryData(profileKey)).toEqual({ id: actor.subject });
  await act(async () => { held.resolve(token("invite-token")); });
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.error).toBeInstanceOf(InvitationAuthorityChangedError));
  expect(writes).toEqual([]);
  expect(address()).toHaveValue(email);
  await waitFor(() => expect(send()).toBeEnabled());

  await user.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(writes).toEqual([expectedWrite()]);
});

it("permits an admin to revoke while reserving admin invitations for owners", () => {
  client.setQueryData(membersKey, [{ ...owner, role: "admin" }]);
  const operation = captureOperationLifetime();
  const revoke = captureInvitationAuthority(client, operation, null, true);
  const invite = captureInvitationAuthority(client, operation, "admin", true);
  try {
    expect(() => revoke.assertCurrent()).not.toThrow();
    expect(() => invite.assertCurrent()).toThrow(InvitationAuthorityChangedError);
  } finally {
    revoke.dispose();
    invite.dispose();
  }
});

it("keeps a selected admin draft on permission loss and requires a fresh Send after permission returns", async () => {
  const held = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({ tokens: [held.promise], responses: [created()] });
  const user = userEvent.setup();
  const view = render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  await openDraft(user);
  await chooseAdmin(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());
  view.rerender(<AddMemberDialog canInviteAdmin={false} />);
  expect(screen.getByText(/choose another role/i)).toBeVisible();
  expect(address()).toHaveValue(email);

  await act(async () => { held.resolve(token("invite-token")); });
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe("error"));
  expect(send()).toBeDisabled();
  expect(writes).toEqual([]);
  view.rerender(<AddMemberDialog canInviteAdmin />);
  expect(screen.getByLabelText("Select role for new member")).toHaveTextContent(/Admin/);
  await user.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(writes).toEqual([expectedWrite(email, "admin")]);
});

it("retires a cancelled send even when the same draft is reopened before dispatch", async () => {
  const held = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({ tokens: [held.promise], responses: [created()] });
  const user = userEvent.setup();
  render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());
  await user.keyboard("{Escape}");
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  await user.click(screen.getByRole("button", { name: "Add Member" }));
  expect(address()).toHaveValue(email);

  await act(async () => { held.resolve(token("invite-token")); });
  await waitFor(() => expect(send()).toBeEnabled());
  expect(writes).toEqual([]);
  await user.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(writes).toEqual([expectedWrite()]);
});

it("rejects a held send if its original session retires before dispatch", async () => {
  const held = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({ tokens: [held.promise] });
  const user = userEvent.setup();
  render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledOnce());
  await act(async () => {
    activateOperationLifetime(createOperationLifetime({ ...actor, subject: "replacement-owner" }));
    held.resolve(token("invite-token"));
  });
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.error).toMatchObject({ name: "StaleOperationError" }));
  expect(writes).toEqual([]);
});

it("stops a CSRF retry when the draft changes while the replacement token is pending", async () => {
  const replacement = Promise.withResolvers<Response>();
  const { nextToken, writes } = transport({
    tokens: [token("invite-token"), replacement.promise],
    responses: [refused(403, "CSRF_INVALID"), created()],
  });
  const user = userEvent.setup();
  render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(nextToken).toHaveBeenCalledTimes(2));
  fireEvent.change(address(), { target: { value: "new@example.test" } });
  await act(async () => { replacement.resolve(token("replacement")); });
  await waitFor(() => expect(send()).toBeEnabled());
  expect(writes).toEqual([expectedWrite()]);
  expect(toast.error).toHaveBeenCalledWith("Failed to send the invitation", {
    description: "The invitation draft is no longer current. Review it before sending.",
  });
  await user.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(writes).toEqual([expectedWrite(), expectedWrite("new@example.test", "member", "replacement")]);
});

it("does not retry a step-up-refused invite when the draft changes before verification finishes", async () => {
  const verified = Promise.withResolvers<boolean>();
  const stepUp = vi.fn(() => verified.promise);
  registerStepUpHandler(stepUp);
  const { writes } = transport({ responses: [refused(401, "STEP_UP_REQUIRED"), created()] });
  const user = userEvent.setup();
  render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(stepUp).toHaveBeenCalledOnce());
  fireEvent.change(address(), { target: { value: "new@example.test" } });
  await act(async () => { verified.resolve(true); });
  await waitFor(() => expect(send()).toBeEnabled());
  expect(writes).toEqual([expectedWrite()]);
  expect(address()).toHaveValue("new@example.test");
  await user.click(send());
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(writes).toEqual([expectedWrite(), expectedWrite("new@example.test")]);
});

it("preserves an edited draft when a request that already reached the server succeeds", async () => {
  const response = Promise.withResolvers<Response>();
  const { writes } = transport({ responses: [response.promise] });
  const user = userEvent.setup();
  render(<AddMemberDialog canInviteAdmin />, { wrapper: Provider });
  await openDraft(user);
  await user.click(send());
  await waitFor(() => expect(writes).toEqual([expectedWrite()]));
  fireEvent.change(address(), { target: { value: "new@example.test" } });
  await act(async () => { response.resolve(created()); });
  await waitFor(() => expect(send()).toBeEnabled());
  expect(address()).toHaveValue("new@example.test");
});
