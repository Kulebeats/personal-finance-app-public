import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SessionBoundary } from "@/components/session/SessionBoundary";
import { SessionProvider } from "@/contexts/SessionContext";
import { captureOperationLifetime } from "@/lib/operation-lifetime";
import { beginSessionTransition, completeSessionTransition, invalidateSession } from "@/lib/session";

vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock("@/contexts/SettingsContext", () => ({ SettingsProvider: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/session/HouseholdCalendarZone", () => ({
  HouseholdCalendarZone: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/pages/settings/sections/ProfileSection", () => ({ default: () => <h2>Personal profile</h2> }));

const subject = { id: "11111111-1111-4111-8111-111111111111", email: "subject@example.invalid", displayName: null };
const household = { id: "22222222-2222-4222-8222-222222222222", name: "Synthetic home", currency: "ZMW", fiscalYearStartMonth: 1 };
const personalSession = { state: "verified_without_household", subject };
const readySession = { state: "ready", subject, household: { id: household.id, role: "owner" } };
const ok = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
const refused = (status: number, code: string) => Response.json({ error: { code, message: "Internal request details" } }, { status });
const csrf = () => Response.json({ csrfToken: "synthetic-token" });
const name = () => screen.getByRole("textbox", { name: "Household Name" });
const create = () => screen.getByRole("button", { name: "Create Household" });
const enterName = () => fireEvent.change(name(), { target: { value: ` ${household.name} ` } });
let previousOnline: boolean;

type Reply = () => Response | Promise<Response>;
async function mount({ session = () => ok(personalSession), token = csrf, write = () => ok({ household }, 201) }: {
  session?: Reply; token?: Reply; write?: Reply;
} = {}) {
  const posts: RequestInit[] = [];
  const readSession = vi.fn(session);
  const getToken = vi.fn(token);
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input);
    if (path === "/api/auth/session") return readSession();
    if (path === "/api/csrf-token") return getToken();
    if (path === "/api/household" && init?.method === "POST") { posts.push(init); return write(); }
    throw new Error(`Unexpected create-household request: ${path}`);
  }));
  render(<SessionProvider><SessionBoundary><h2>Household workspace</h2></SessionBoundary></SessionProvider>);
  await screen.findByRole("heading", { name: "Create Your Household" });
  return { posts, readSession, getToken };
}

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  window.history.replaceState({}, "", "/settings/household");
  completeSessionTransition(beginSessionTransition(), undefined, false);
});
afterEach(() => {
  cleanup(); vi.unstubAllGlobals(); vi.clearAllMocks();
  completeSessionTransition(beginSessionTransition(), undefined, false);
  onlineManager.setOnline(previousOnline);
  window.history.replaceState({}, "", "/");
});

it("keeps an offline submission local and creates once after a new online click", async () => {
  const receipt = Promise.withResolvers<Response>();
  const session = vi.fn(() => ok(readySession)).mockImplementationOnce(() => ok(personalSession));
  const { posts, getToken, readSession } = await mount({ session, write: () => receipt.promise });
  enterName();
  act(() => {
    onlineManager.setOnline(false);
    fireEvent.submit(name().closest("form")!);
  });
  expect(create()).toBeDisabled();
  expect(screen.getByText(/reconnect to create/i)).toBeVisible();
  expect(getToken).not.toHaveBeenCalled();

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(create()).toBeEnabled());
  expect(posts).toHaveLength(0);
  fireEvent.click(create());
  await waitFor(() => expect(posts).toHaveLength(1));
  fireEvent.submit(name().closest("form")!);
  expect(posts).toHaveLength(1);
  expect(JSON.parse(String(posts[0].body))).toEqual({ name: household.name, currency: "ZMW" });
  const headers = new Headers(posts[0].headers);
  expect(headers.get("x-capital-subject")).toBe(subject.id);
  expect(headers.get("x-capital-household")).toBeNull();
  expect(headers.get("x-csrf-token")).toBe("synthetic-token");

  await act(async () => receipt.resolve(ok({ household }, 201)));
  expect(await screen.findByRole("heading", { name: "Household workspace" })).toBeVisible();
  expect(readSession).toHaveBeenCalledTimes(2);
  expect(toast.success).toHaveBeenCalledOnce();
  expect(posts).toHaveLength(1);
});

it.each([false, true])("requires a fresh click after a brief disconnect during CSRF (replacement: %s)", async replacement => {
  const held = Promise.withResolvers<Response>();
  const token = vi.fn<Reply>(() => held.promise);
  const write = vi.fn(() => ok({ household }, 201));
  if (replacement) {
    token.mockImplementationOnce(csrf);
    write.mockImplementationOnce(() => refused(403, "CSRF_INVALID"));
  }
  const session = vi.fn(() => ok(readySession)).mockImplementationOnce(() => ok(personalSession));
  const { posts, getToken, readSession } = await mount({ token, write, session });
  enterName();
  fireEvent.click(create());
  await waitFor(() => expect(getToken).toHaveBeenCalledTimes(replacement ? 2 : 1));
  const refusedPosts = replacement ? 1 : 0;
  expect(posts).toHaveLength(refusedPosts);
  await act(async () => {
    onlineManager.setOnline(false);
    onlineManager.setOnline(true);
    held.resolve(csrf());
  });
  expect(await screen.findByRole("alert")).toHaveTextContent(/connection changed/i);
  expect(name()).toHaveValue(` ${household.name} `);
  expect(posts).toHaveLength(refusedPosts);
  expect(readSession).toHaveBeenCalledOnce();
  fireEvent.click(create());
  expect(await screen.findByRole("heading", { name: "Household workspace" })).toBeVisible();
  expect(posts).toHaveLength(refusedPosts + 1);
});

it.each(["navigation", "session replacement"] as const)("abandons the held CSRF attempt after %s", async change => {
  const held = Promise.withResolvers<Response>();
  const replacement = { ...personalSession, subject: { ...subject, id: household.id } };
  const session = vi.fn(() => ok(replacement)).mockImplementationOnce(() => ok(personalSession));
  if (change === "navigation") session.mockImplementation(() => ok(personalSession));
  const { posts, getToken } = await mount({ token: () => held.promise, session });
  enterName();
  fireEvent.click(create());
  await waitFor(() => expect(getToken).toHaveBeenCalledOnce());
  const originalOperation = captureOperationLifetime();

  if (change === "navigation") {
    fireEvent.click(screen.getByRole("link", { name: "Profile" }));
    expect(await screen.findByRole("heading", { name: "Personal profile" })).toBeVisible();
    expect(captureOperationLifetime()).toBe(originalOperation);
  } else {
    act(() => invalidateSession());
    await waitFor(() => expect(captureOperationLifetime()?.expectations?.subject).toBe(household.id));
    expect(await screen.findByRole("heading", { name: "Create Your Household" })).toBeVisible();
  }
  await act(async () => held.resolve(csrf()));
  expect(posts).toHaveLength(0);
  expect(toast.success).not.toHaveBeenCalled();
});

it("refuses an oversized name locally and retains a draft with safe copy after a proven refusal", async () => {
  const { posts, readSession } = await mount({ write: () => refused(422, "VALIDATION_ERROR") });
  fireEvent.change(name(), { target: { value: "x".repeat(256) } });
  expect(create()).toBeDisabled();
  fireEvent.submit(name().closest("form")!);
  expect(posts).toHaveLength(0);

  enterName();
  fireEvent.click(create());
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Some of the details aren't valid. Check them and try again.");
  expect(alert).not.toHaveTextContent("Internal request details");
  expect(name()).toHaveValue(` ${household.name} `);
  expect(posts).toHaveLength(1);
  expect(readSession).toHaveBeenCalledOnce();
  expect(toast.success).not.toHaveBeenCalled();
});

it.each([
  { outcome: "bad envelope", write: () => Response.json({ success: false, data: { household } }, { status: 201 }) },
  { outcome: "partial reply", write: () => ok({ household: { id: household.id, name: household.name } }, 201) },
  { outcome: "invalid ID", write: () => ok({ household: { ...household, id: "missing" } }, 201) },
  { outcome: "changed name", write: () => ok({ household: { ...household, name: "Different home" } }, 201) },
  { outcome: "changed currency", write: () => ok({ household: { ...household, currency: "USD" } }, 201) },
  { outcome: "lost reply", write: () => { throw new TypeError("Internal transport details"); } },
  { outcome: "post-commit failure", write: () => refused(503, "UNAVAILABLE") },
])("checks the signed session after a $outcome and never reports creation success", async ({ outcome, write }) => {
  const recheck = Promise.withResolvers<Response>();
  const session = vi.fn<Reply>(() => recheck.promise).mockImplementationOnce(() => ok(personalSession));
  const { posts, readSession } = await mount({ session, write });
  enterName();
  fireEvent.click(create());
  await waitFor(() => expect(readSession).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("button", { name: "Create Household" })).not.toBeInTheDocument();
  expect(posts).toHaveLength(1);

  await act(async () => recheck.resolve(ok(outcome === "partial reply" ? personalSession : readySession)));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/could not confirm/i);
  expect(alert).not.toHaveTextContent(/Internal/);
  if (outcome === "partial reply") {
    expect(name()).toHaveValue("");
    expect(create()).toBeDisabled();
  } else {
    expect(screen.getByRole("heading", { name: "Household workspace" })).toBeVisible();
  }
  expect(toast.success).not.toHaveBeenCalled();
  expect(posts).toHaveLength(1);
  expect(readSession).toHaveBeenCalledTimes(2);
});

it("only retries the session read if the recheck following a lost reply also fails", async () => {
  const session = vi.fn(() => ok(readySession))
    .mockImplementationOnce(() => ok(personalSession))
    .mockImplementationOnce(() => refused(503, "UNAVAILABLE"));
  const { posts, readSession } = await mount({ session, write: () => { throw new TypeError("Connection lost"); } });
  enterName();
  fireEvent.click(create());
  expect(await screen.findByRole("heading", { name: "Unable to check your session" })).toBeVisible();
  expect(screen.queryByRole("button", { name: "Create Household" })).not.toBeInTheDocument();
  expect(readSession).toHaveBeenCalledTimes(2);
  expect(posts).toHaveLength(1);

  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByRole("heading", { name: "Household workspace" })).toBeVisible();
  expect(readSession).toHaveBeenCalledTimes(3);
  expect(posts).toHaveLength(1);
  expect(toast.success).not.toHaveBeenCalled();
});
