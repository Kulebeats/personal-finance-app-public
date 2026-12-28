import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemberActionChangedError } from "@/hooks/member-action-intent";
import { useHouseholdMembers, type HouseholdMember } from "@/hooks/use-settings";
import { clearCsrfToken, registerStepUpHandler } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { MemberList } from "../MemberList";

const { notice } = vi.hoisted(() => ({
  notice: vi.fn<(_title: string, options?: { action?: { onClick: () => void } }) => number>(() => 1),
}));
vi.mock("sonner", () => ({ toast: Object.assign(notice, { dismiss: vi.fn(), error: vi.fn(), success: vi.fn() }) }));

const owner: HouseholdMember = { userId: "owner", name: "Harriet Owner", role: "owner", joinedAt: "2026-01-01T00:00:00Z" };
const member: HouseholdMember = { userId: "peer", name: "Moses Member", role: "member", joinedAt: "2026-02-01T00:00:00Z" };
const rejoined = { ...member, joinedAt: "2026-03-01T00:00:00Z" };
const initialRoster = [owner, member];
const rosterKey = ["householdMembers"];
const profileKey = ["profile"];
const removeName = "Remove Moses Member from household";
const roleName = "Change role for Moses Member";
const rosterPath = "/api/household/members";
const deleteWrite = { path: `${rosterPath}/peer`, method: "DELETE", subject: owner.userId, body: undefined };
const roleWrite = { path: `${rosterPath}/peer/role`, method: "PUT", subject: owner.userId, body: '{"role":"view_only"}' };
const token = () => Response.json({ csrfToken: "fixture-token" });
const failure = (status: number, code: string) => Response.json({ error: { code } }, { status });
type Action = "removal" | "role change";

let client: QueryClient;
let wasOnline: boolean;

function Roster() {
  const { data } = useHouseholdMembers();
  return data ? <MemberList members={data} currentUserId={owner.userId} /> : <p>Roster unavailable</p>;
}

function mount() {
  render(<QueryClientProvider client={client}><Roster /></QueryClientProvider>);
}

function transport(firstToken?: Promise<Response>, response?: Response) {
  let roster: HouseholdMember[] | number = initialRoster;
  const csrf = vi.fn(async () => token());
  if (firstToken) csrf.mockReturnValueOnce(firstToken);
  const writes: Array<{ path: string; method: string; subject: string | null; body: BodyInit | null | undefined }> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && path === "/api/csrf-token") return csrf();
    if (method === "GET" && path === rosterPath) {
      return typeof roster === "number"
        ? failure(roster, roster === 403 ? "FORBIDDEN" : "UNAVAILABLE")
        : Response.json({ success: true, data: { members: roster } });
    }
    if ((path === deleteWrite.path && method === "DELETE") || (path === roleWrite.path && method === "PUT")) {
      writes.push({ path, method, body: init?.body, subject: new Headers(init?.headers).get("x-capital-subject") });
      if (writes.length === 1 && response) return response;
      if (Array.isArray(roster)) {
        roster = method === "DELETE"
          ? roster.filter(row => row.userId !== member.userId)
          : roster.map(row => row.userId === member.userId ? { ...row, role: "view_only" } : row);
      }
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected request: ${method} ${path}`);
  }));
  return { csrf, writes, setRoster: (next: HouseholdMember[] | number) => { roster = next; } };
}

function queueRemoval() {
  const timers = vi.spyOn(globalThis, "setTimeout");
  fireEvent.click(screen.getByRole("button", { name: removeName }));
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Remove Member" }));
  const expire = timers.mock.calls.findLast(([, delay]) => delay === 5000)?.[0];
  timers.mockRestore();
  if (typeof expire !== "function") throw new Error("Expected the removal Undo timer");
  return () => expire();
}

async function submit(action: Action) {
  if (action === "removal") {
    act(queueRemoval());
  } else {
    const user = userEvent.setup();
    await user.click(screen.getByRole("combobox", { name: roleName }));
    await user.click(screen.getByRole("option", { name: "View Only" }));
  }
}

const refresh = () => client.refetchQueries({ queryKey: rosterKey, exact: true });

async function expectBlocked() {
  await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.error).toBeInstanceOf(MemberActionChangedError));
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  vi.clearAllMocks();
  clearCsrfToken();
  activateOperationLifetime(createOperationLifetime({ subject: owner.userId, household: "household" }));
  client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  client.setQueryData(rosterKey, initialRoster);
  client.setQueryData(profileKey, { id: owner.userId });
});

afterEach(() => {
  cleanup();
  client.clear();
  retireOperationLifetime();
  registerStepUpHandler(null);
  clearCsrfToken();
  onlineManager.setOnline(wasOnline);
  vi.unstubAllGlobals();
});

describe.each(["removal", "role change"] as const)("%s of a confirmed membership", (action) => {
  it("blocks a held request after the same user rejoins, then accepts a fresh action", async () => {
    const first = Promise.withResolvers<Response>();
    const { csrf, writes, setRoster } = transport(first.promise);
    mount();
    await submit(action);
    await waitFor(() => expect(csrf).toHaveBeenCalledOnce());
    expect(client.getQueryData(rosterKey)).toEqual(initialRoster);

    setRoster([owner, rejoined]);
    await act(async () => {
      await refresh();
      first.resolve(token());
    });
    await expectBlocked();
    expect(writes).toEqual([]);
    expect(client.getQueryData(rosterKey)).toEqual([owner, rejoined]);

    await waitFor(() => {
      if (action === "removal") expect(screen.getByRole("button", { name: removeName })).not.toHaveAttribute("aria-disabled", "true");
      else expect(screen.getByRole("combobox", { name: roleName })).toBeEnabled();
    });
    await submit(action);
    await waitFor(() => expect(writes).toEqual([action === "removal" ? deleteWrite : roleWrite]));
    await waitFor(() => expect(client.getQueryData(rosterKey)).toEqual(
      action === "removal" ? [owner] : [owner, { ...rejoined, role: "view_only" }],
    ));
  });

  it("does not revive a held request after a refused roster recovers", async () => {
    const first = Promise.withResolvers<Response>();
    const { csrf, writes, setRoster } = transport(first.promise);
    mount();
    await submit(action);
    await waitFor(() => expect(csrf).toHaveBeenCalledOnce());

    await act(async () => {
      setRoster(403);
      await refresh();
      expect(client.getQueryData(rosterKey)).toEqual(initialRoster);
      setRoster(initialRoster);
      await refresh();
      first.resolve(token());
    });
    await expectBlocked();
    expect(writes).toEqual([]);
  });

  it("checks the membership again after step-up", async () => {
    const verified = Promise.withResolvers<boolean>();
    const stepUp = vi.fn(() => verified.promise);
    registerStepUpHandler(stepUp);
    const { writes, setRoster } = transport(undefined, failure(401, "STEP_UP_REQUIRED"));
    mount();
    await submit(action);
    await waitFor(() => expect(stepUp).toHaveBeenCalledOnce());

    setRoster([owner, rejoined]);
    await act(async () => {
      await refresh();
      verified.resolve(true);
    });
    await expectBlocked();
    expect(writes).toEqual([action === "removal" ? deleteWrite : roleWrite]);
    expect(client.getQueryData(rosterKey)).toEqual([owner, rejoined]);
  });
});

it("retires a removal in the Undo window when the roster briefly reports a different join", async () => {
  const { csrf, writes, setRoster } = transport();
  mount();
  const expire = queueRemoval();

  await act(async () => {
    setRoster([owner, rejoined]);
    await refresh();
    setRoster(initialRoster);
    await refresh();
    expire();
  });
  expect(client.getMutationCache().getAll()).toEqual([]);
  expect(csrf).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it("keeps ordinary Undo available before any removal is sent", () => {
  const { csrf, writes } = transport();
  mount();
  const expire = queueRemoval();
  const undo = notice.mock.calls.findLast(([title]) => title === "Member will be removed")?.[1]?.action?.onClick;
  if (!undo) throw new Error("Expected an Undo action");
  act(undo);
  act(expire);

  expect(client.getQueryData(rosterKey)).toEqual(initialRoster);
  expect(csrf).not.toHaveBeenCalled();
  expect(writes).toEqual([]);
});

it("retires a held role change when the cached profile switches and then returns", async () => {
  const first = Promise.withResolvers<Response>();
  const { csrf, writes } = transport(first.promise);
  mount();
  await submit("role change");
  await waitFor(() => expect(csrf).toHaveBeenCalledOnce());

  await act(async () => {
    client.setQueryData(profileKey, { id: "another-manager" });
    client.setQueryData(profileKey, { id: owner.userId });
    first.resolve(token());
  });
  await expectBlocked();
  expect(writes).toEqual([]);
});

it("can send a held removal after a transient roster failure preserves the confirmed membership", async () => {
  const first = Promise.withResolvers<Response>();
  const { csrf, writes, setRoster } = transport(first.promise);
  mount();
  await submit("removal");
  await waitFor(() => expect(csrf).toHaveBeenCalledOnce());

  setRoster(503);
  await act(async () => {
    await refresh();
    first.resolve(token());
  });
  await waitFor(() => expect(writes).toEqual([deleteWrite]));
});
