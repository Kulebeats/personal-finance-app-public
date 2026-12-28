import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComponentProps, MouseEventHandler } from "react";
import type { HouseholdMember } from "@/hooks/use-settings";
import type { MemberActionIntent } from "@/hooks/member-action-intent";
import {
  activateOperationLifetime,
  createOperationLifetime,
  retireOperationLifetime,
} from "@/lib/operation-lifetime";
import { MemberList } from "../MemberList";

const { mutate, notify, dismiss, rememberConfirmation } = vi.hoisted(() => ({
  mutate: vi.fn<(_intent: MemberActionIntent, options: { onSettled: () => void }) => void>(),
  notify: vi.fn<(_title: string, options: { action: { label: string; onClick: () => void } }) => number>(),
  dismiss: vi.fn(),
  rememberConfirmation: vi.fn<(handler: MouseEventHandler<HTMLButtonElement> | undefined) => void>(),
}));

vi.mock("@/hooks/use-settings", () => ({
  useUpdateMemberRole: () => ({ mutate: vi.fn(), isPending: false }),
  useRemoveMember: () => ({
    mutate,
    isPending: false,
    captureIntent: (actor: HouseholdMember, target: HouseholdMember, operation: MemberActionIntent["operation"]) => ({
      actor, target, operation, isCurrent: () => true, retire: vi.fn(),
    }),
  }),
}));
vi.mock("@/hooks/use-household-membership", () => ({
  useTransferOwnership: () => ({ mutate: vi.fn(), isPending: false }),
}));
vi.mock("sonner", () => ({ toast: Object.assign(notify, { dismiss }) }));
vi.mock("@/components/ui/alert-dialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/components/ui/alert-dialog")>();
  return {
    ...actual,
    AlertDialogAction: (props: ComponentProps<typeof actual.AlertDialogAction>) => {
      if (props.children === "Remove Member") rememberConfirmation(props.onClick);
      return <actual.AlertDialogAction {...props} />;
    },
  };
});

const owner: HouseholdMember = { userId: "owner", name: "Harriet Owner", role: "owner", joinedAt: null };
const admin: HouseholdMember = { userId: "admin", name: "Amina Admin", role: "admin", joinedAt: null };
const peer: HouseholdMember = {
  userId: "peer", name: "Moses Member", role: "member", joinedAt: "2025-01-01T00:00:00Z",
};
const roster = [owner, admin, peer];
const opener = (member: HouseholdMember) => screen.getByLabelText(`Remove ${member.name} from household`);
const dialog = () => screen.queryByRole("alertdialog", { name: "Remove Member" });
let wasOnline: boolean;

function review(member: HouseholdMember) {
  const trigger = opener(member);
  trigger.focus();
  fireEvent.click(trigger);
}

function confirm() {
  const confirmation = screen.getByRole("alertdialog", { name: "Remove Member" });
  fireEvent.click(within(confirmation).getByRole("button", { name: "Remove Member" }));
}

function captureUndo() {
  const action = notify.mock.lastCall?.[1].action;
  expect(action?.label).toBe("Undo");
  return action!.onClick;
}

function captureTimer(calls: ReadonlyArray<Parameters<typeof setTimeout>>) {
  const callback = calls.findLast(([, delay]) => delay === 5000)?.[0];
  if (typeof callback !== "function") throw new Error("Expected one pending removal timer");
  return () => callback();
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  let nextId = 0;
  notify.mockImplementation(() => ++nextId);
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(wasOnline);
  retireOperationLifetime();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it.each(["review", "Undo window"] as const)("cancels the %s on disconnect, even before React renders an offline state", (phase) => {
  const timer = vi.spyOn(globalThis, "setTimeout");
  render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  const staleConfirm = rememberConfirmation.mock.lastCall?.[0];
  if (!staleConfirm) throw new Error("Expected a mounted confirmation callback");
  if (phase === "Undo window") {
    confirm();
    act(() => { vi.advanceTimersByTime(1000); });
  }
  const staleTimer = phase === "Undo window" ? captureTimer(timer.mock.calls) : undefined;

  act(() => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    staleConfirm({ preventDefault: vi.fn() } as unknown as Parameters<typeof staleConfirm>[0]);
    staleTimer?.();
    vi.advanceTimersByTime(5000);
  });
  act(() => { vi.advanceTimersByTime(0); });
  expect(dialog()).not.toBeInTheDocument();
  expect(screen.getByText(/Removal cancelled.*access is unchanged/i)).toBeVisible();
  expect(opener(peer)).toHaveFocus();
  if (phase === "Undo window") expect(dismiss).toHaveBeenCalledWith(1);
  expect(mutate).not.toHaveBeenCalled();

  review(peer);
  confirm();
  act(() => { vi.advanceTimersByTime(4999); });
  expect(mutate).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(1); });
  expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: owner, target: peer }), expect.anything());
});

it("keeps an already submitted removal pending when the connection drops", () => {
  render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  confirm();
  act(() => { vi.advanceTimersByTime(5000); });
  expect(mutate).toHaveBeenCalledTimes(1);

  act(() => { onlineManager.setOnline(false); });
  expect(screen.queryByText(/access is unchanged/i)).not.toBeInTheDocument();
  act(() => { onlineManager.setOnline(true); });
  fireEvent.click(opener(admin));
  expect(dialog()).not.toBeInTheDocument();
  act(() => mutate.mock.lastCall?.[1].onSettled());
  expect(opener(admin)).not.toHaveAttribute("aria-disabled", "true");
  expect(mutate).toHaveBeenCalledTimes(1);
});

it("retires a cancelled confirmation callback even after the same target is reopened", () => {
  render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  const firstConfirm = rememberConfirmation.mock.lastCall?.[0];
  if (!firstConfirm) throw new Error("Expected a mounted confirmation callback");
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
  act(() => { vi.advanceTimersByTime(0); });
  expect(opener(peer)).toHaveFocus();

  review(admin);
  fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
  review(peer);
  act(() => firstConfirm({ preventDefault: vi.fn() } as unknown as Parameters<typeof firstConfirm>[0]));
  expect(dialog()).toHaveTextContent(peer.name);
  expect(notify).not.toHaveBeenCalled();
  confirm();
  act(() => { vi.advanceTimersByTime(5000); });
  expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: owner, target: peer }), expect.anything());
});

it("admits only one removal from confirmation through mutation settlement", () => {
  render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  fireEvent.click(opener(admin));
  expect(dialog()).toHaveTextContent(peer.name);
  confirm();

  expect(opener(admin)).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(opener(admin));
  expect(dialog()).not.toBeInTheDocument();
  expect(notify).toHaveBeenCalledTimes(1);
  act(() => vi.advanceTimersByTime(4999));
  expect(mutate).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(1));
  expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: owner, target: peer }), expect.anything());
  expect(dismiss).toHaveBeenCalledWith(1);

  fireEvent.click(opener(admin));
  expect(dialog()).not.toBeInTheDocument();
  act(() => mutate.mock.lastCall?.[1].onSettled());
  review(admin);
  expect(dialog()).toHaveTextContent(admin.name);
});

it("retires the old Undo and timer even when the same member is later confirmed again", () => {
  const timer = vi.spyOn(globalThis, "setTimeout");
  render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  confirm();
  const firstUndo = captureUndo();
  const firstTimer = captureTimer(timer.mock.calls);
  act(firstUndo);
  expect(dismiss).toHaveBeenCalledWith(1);

  review(admin);
  confirm();
  const secondUndo = captureUndo();
  const secondTimer = captureTimer(timer.mock.calls);
  act(secondUndo);

  review(peer);
  confirm();
  const latestNotice = notify.mock.results.at(-1)?.value;
  act(() => {
    firstUndo();
    secondUndo();
    firstTimer();
    secondTimer();
  });
  expect(mutate).not.toHaveBeenCalled();
  expect(dismiss).not.toHaveBeenCalledWith(latestNotice);
  act(() => vi.advanceTimersByTime(5000));
  expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: owner, target: peer }), expect.anything());
});

describe.each(["review", "Undo window"] as const)("while in the %s", (phase) => {
  it.each([
    { change: "switching to another manager", actor: admin.userId, members: roster },
    { change: "changing the actor role", actor: owner.userId, members: [{ ...owner, role: "admin" }, admin, peer] },
    { change: "losing actor membership", actor: owner.userId, members: [admin, peer] },
    { change: "losing the target", actor: owner.userId, members: [owner, admin] },
    { change: "changing the target role", actor: owner.userId, members: [owner, admin, { ...peer, role: "view_only" }] },
    { change: "replacing the target membership", actor: owner.userId, members: [owner, admin, { ...peer, joinedAt: "2025-02-01T00:00:00Z" }] },
  ] satisfies { change: string; actor: string; members: HouseholdMember[] }[])("retires the intent after $change", ({ actor, members }) => {
    const tree = render(<MemberList currentUserId={owner.userId} members={roster} />);
    review(peer);
    if (phase === "Undo window") confirm();

    tree.rerender(<MemberList currentUserId={actor} members={members} />);
    expect(dialog()).not.toBeInTheDocument();
    if (phase === "Undo window") expect(dismiss).toHaveBeenCalledWith(1);
    tree.rerender(<MemberList currentUserId={owner.userId} members={roster} />);
    expect(dialog()).not.toBeInTheDocument();
    expect(opener(peer)).not.toHaveAttribute("aria-disabled", "true");
    act(() => vi.advanceTimersByTime(5000));
    expect(mutate).not.toHaveBeenCalled();
  });
});

it("keeps the reviewed removal through a refreshed roster with the same memberships", () => {
  const tree = render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  tree.rerender(<MemberList currentUserId={owner.userId} members={roster.map((member) => ({ ...member }))} />);
  expect(dialog()).toHaveTextContent(peer.name);
  confirm();
  tree.rerender(<MemberList currentUserId={owner.userId} members={[{ ...owner }, { ...peer }]} />);
  act(() => vi.advanceTimersByTime(5000));
  expect(mutate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ actor: owner, target: peer }), expect.anything());
});

it("invalidates the Undo and scheduled callback on unmount", () => {
  const timer = vi.spyOn(globalThis, "setTimeout");
  const tree = render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  confirm();
  const undo = captureUndo();
  const submit = captureTimer(timer.mock.calls);
  tree.unmount();
  expect(dismiss).toHaveBeenCalledWith(1);
  act(() => {
    undo();
    submit();
    vi.advanceTimersByTime(5000);
  });
  expect(mutate).not.toHaveBeenCalled();
});

it("retires the scheduled callback when the signed operation changes before a roster render", () => {
  const firstOperation = createOperationLifetime({ subject: owner.userId, household: "first" });
  activateOperationLifetime(firstOperation);
  const timer = vi.spyOn(globalThis, "setTimeout");
  render(<MemberList currentUserId={owner.userId} members={roster} />);
  review(peer);
  confirm();
  const undo = captureUndo();
  const submit = captureTimer(timer.mock.calls);

  act(() => {
    activateOperationLifetime(createOperationLifetime({ subject: owner.userId, household: "second" }));
    undo();
    submit();
  });
  expect(dismiss).toHaveBeenCalledWith(1);
  expect(mutate).not.toHaveBeenCalled();
});
