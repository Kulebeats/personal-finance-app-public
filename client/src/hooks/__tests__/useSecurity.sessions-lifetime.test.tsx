import { QueryClientProvider, useQueryClient } from "@tanstack/react-query";
import { act, cleanup, renderHook, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import type { SessionStatus } from "@shared/session-status";
import { SessionProvider, useSession } from "@/contexts/SessionContext";
import { registerStepUpHandler } from "@/lib/api";
import { beginSessionTransition, completeSessionTransition } from "@/lib/session";
import { useRevokeSession, useSessions, type Session } from "../useSecurity";

const sessionsPath = "/api/settings/security/sessions";
const initialIdentity = {
  subject: "11111111-1111-4111-8111-000000000001", household: "22222222-2222-4222-8222-000000000001",
};
const nextIdentity = {
  subject: "11111111-1111-4111-8111-000000000002", household: "22222222-2222-4222-8222-000000000002",
};
type Identity = typeof initialIdentity;

function ready({ subject, household }: Identity): SessionStatus {
  return {
    state: "ready",
    subject: { id: subject, email: `${subject}@example.test`, displayName: subject },
    household: { id: household, role: "owner" },
  };
}

function session(id: string): Session {
  return {
    id, deviceName: null, deviceType: "desktop", browser: "Firefox", os: "Linux",
    ipAddress: null, location: null, isTrusted: false, isCurrent: true,
    lastActiveAt: "2026-02-12T12:00:00Z", createdAt: "2026-02-12T12:00:00Z",
  };
}

const json = (data: unknown) => Response.json({ success: true, data });
const sessions = (...rows: Session[]) => json({ sessions: rows });
const signedGet = (identity: Identity) => ({ ...identity, method: "GET", credentials: "include" });

function requestIdentity(init?: RequestInit) {
  const headers = new Headers(init?.headers);
  return {
    subject: headers.get("X-Capital-Subject"), household: headers.get("X-Capital-Household"),
    method: init?.method ?? "GET", credentials: init?.credentials,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Use the provider's real verified lifetime, with the same keyed ready mount as the app boundary.
function ReadyMount({ children }: { children: ReactNode }) {
  const { status, lifetime } = useSession();
  if (status?.state !== "ready" || !lifetime) return <p role="status">Checking session</p>;
  return <QueryClientProvider key={lifetime.operation.id} client={lifetime.client}>{children}</QueryClientProvider>;
}

function mountSessions({
  readSessions = sessions,
  handleOtherRequest,
}: {
  readSessions?: (row: Session) => Response;
  handleOtherRequest?: (url: string, init?: RequestInit) => Response;
} = {}) {
  const initialRow = session("33333333-3333-4333-8333-000000000001");
  const nextRow = session("33333333-3333-4333-8333-000000000002");
  let statusReply: () => Response | Promise<Response> = () => json(ready(initialIdentity));
  let sessionsReply: () => Response | Promise<Response> = () => readSessions(initialRow);
  const reads: Array<ReturnType<typeof requestIdentity>> = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/auth/session") return statusReply();
    if (url === sessionsPath && (init?.method ?? "GET") === "GET") {
      reads.push(requestIdentity(init));
      return sessionsReply();
    }
    if (handleOtherRequest) return handleOtherRequest(url, init);
    throw new Error(`Unexpected request ${url}`);
  }));

  const { hook } = memoryLocation({ path: "/settings/security" });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <Router hook={hook}>
      <SessionProvider><ReadyMount>{children}</ReadyMount></SessionProvider>
    </Router>
  );
  const view = renderHook(() => ({ query: useSessions(), revoke: useRevokeSession(), client: useQueryClient() }), { wrapper });
  return {
    ...view, initialRow, nextRow, reads,
    holdSessionsRead() {
      const reply = deferred<Response>();
      sessionsReply = () => reply.promise;
      return reply;
    },
    holdVerification(identity: Identity, verifiedRow = nextRow) {
      const reply = deferred<Response>();
      statusReply = () => reply.promise;
      sessionsReply = () => readSessions(verifiedRow);
      return () => reply.resolve(json(ready(identity)));
    },
  };
}

afterEach(() => {
  cleanup();
  registerStepUpHandler(null);
  completeSessionTransition(beginSessionTransition(), undefined, false);
  vi.unstubAllGlobals();
});

describe("active sessions reads belong to their verified mount", () => {
  it.each(["transition pending", "verification pending"] as const)(
    "withholds an old observer refetch while %s and reads from the newly verified mount",
    async phase => {
      const view = mountSessions();
      await waitFor(() => expect(view.result.current.query.data).toEqual([view.initialRow]));
      const { client: oldClient, query: { refetch: oldRefetch } } = view.result.current;
      await act(async () => { await oldRefetch(); });
      const activeReads = [signedGet(initialIdentity), signedGet(initialIdentity)];
      expect(view.reads).toEqual(activeReads);

      const replacement = phase === "transition pending" ? initialIdentity : nextIdentity;
      const verify = view.holdVerification(replacement);
      let finishTransition: (() => void) | undefined;
      await act(async () => {
        const transition = beginSessionTransition();
        const finish = () => completeSessionTransition(transition, undefined, false);
        if (phase === "verification pending") finish();
        else finishTransition = finish;
        // The old observer still has its callback before React commits the withdrawal.
        await oldRefetch().catch(() => undefined);
      });
      expect(screen.getByRole("status")).toHaveTextContent("Checking session");
      expect.soft(view.reads, phase).toEqual(activeReads);

      await act(async () => { finishTransition?.(); verify(); });
      await waitFor(() => expect(view.result.current.query.data).toEqual([view.nextRow]));
      expect(view.result.current.client).not.toBe(oldClient);
      const verifiedReads = [...activeReads, signedGet(replacement)];
      expect.soft(view.reads, "verified mount").toEqual(verifiedReads);

      // A callback retained from the old observer must not borrow the replacement authority.
      await act(async () => { await oldRefetch().catch(() => undefined); });
      expect(view.reads).toEqual(verifiedReads);
      expect(view.result.current.query.data).toEqual([view.nextRow]);
    },
  );

  it("does not publish a signed old response that resolves after retirement", async () => {
    const view = mountSessions();
    await waitFor(() => expect(view.result.current.query.data).toEqual([view.initialRow]));
    const { client: oldClient, query: { refetch } } = view.result.current;
    const late = view.holdSessionsRead();
    let pending: Promise<unknown> | undefined;
    act(() => { pending = refetch().catch(() => undefined); });
    const oldReads = [signedGet(initialIdentity), signedGet(initialIdentity)];
    await waitFor(() => expect(view.reads).toEqual(oldReads));

    const verify = view.holdVerification(nextIdentity);
    await act(async () => {
      completeSessionTransition(beginSessionTransition(), undefined, false);
      verify();
    });
    await waitFor(() => expect(view.result.current.query.data).toEqual([view.nextRow]));

    // The transport deliberately ignores abort and delivers the old response anyway.
    await act(async () => {
      late.resolve(sessions(session("33333333-3333-4333-8333-000000000003")));
      await pending;
    });
    expect(view.reads).toEqual([...oldReads, signedGet(nextIdentity)]);
    expect(view.result.current.query.data).toEqual([view.nextRow]);
    expect(oldClient.getQueriesData({})).toEqual([]);
  });

  it("binds the step-up revoke replay and every sessions read through renewed verification", async () => {
    const otherRow = { ...session("33333333-3333-4333-8333-000000000004"), isCurrent: false };
    const target = `${sessionsPath}/${otherRow.id}`;
    const stepUp = deferred<boolean>();
    const requestStepUp = vi.fn((_level: string) => stepUp.promise);
    const deletes: Array<ReturnType<typeof requestIdentity> & { url: string; status: number; csrf: string | null }> = [];
    let confirmed = false;
    let revoked = false;
    registerStepUpHandler(requestStepUp);

    const view = mountSessions({
      readSessions: row => revoked ? sessions(row) : sessions(row, otherRow),
      handleOtherRequest(url, init) {
        if (url === "/api/csrf-token") return Response.json({ csrfToken: "synthetic-csrf" });
        if (init?.method !== "DELETE") throw new Error(`Unexpected request ${url}`);
        const status = url !== target ? 404 : confirmed ? 200 : 401;
        deletes.push({ ...requestIdentity(init), url, status, csrf: new Headers(init.headers).get("x-csrf-token") });
        if (status === 401) return Response.json({ success: false, requiresStepUp: true, level: "SETTINGS",
          error: { code: "STEP_UP_REQUIRED" } }, { status });
        if (status === 404) return Response.json({ success: false, error: { code: "NOT_FOUND" } }, { status });
        revoked = true;
        return Response.json({ success: true, message: "Session revoked" });
      },
    });
    await waitFor(() => expect(view.result.current.query.data).toEqual([view.initialRow, otherRow]));
    const oldClient = view.result.current.client;
    const signedDelete = { ...signedGet(initialIdentity), method: "DELETE", url: target, csrf: "synthetic-csrf" };
    const settled = vi.fn();
    act(() => {
      void view.result.current.revoke.mutateAsync(otherRow.id).then(
        () => settled("success"), error => settled("error", error),
      );
    });
    await waitFor(() => expect(requestStepUp.mock.calls).toEqual([["SETTINGS"]]));
    expect(deletes).toEqual([{ ...signedDelete, status: 401 }]);
    expect(settled).not.toHaveBeenCalled();
    expect(view.result.current.query.data).toEqual([view.initialRow, otherRow]);

    const verify = view.holdVerification(initialIdentity, view.initialRow);
    await act(async () => { confirmed = true; stepUp.resolve(true); });
    const expectedDeletes = [{ ...signedDelete, status: 401 }, { ...signedDelete, status: 200 }];
    await waitFor(() => expect(deletes).toEqual(expectedDeletes));

    // Any immediate invalidation read is allowed, but the verified mount must read again.
    const priorReads = view.reads.length;
    await act(async () => { verify(); });
    await waitFor(() => expect(view.result.current.query.data).toEqual([view.initialRow]));
    expect(view.result.current.client).not.toBe(oldClient);
    expect(view.reads.length).toBeGreaterThan(priorReads);
    expect(view.reads).toEqual(view.reads.map(() => signedGet(initialIdentity)));
    await waitFor(() => expect(settled.mock.calls).toEqual([["success"]]));
    expect(requestStepUp.mock.calls).toEqual([["SETTINGS"]]);
    expect(deletes).toEqual(expectedDeletes);
  });
});
