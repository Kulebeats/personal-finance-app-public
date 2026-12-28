import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginHistoryEntry, Session } from "@/hooks/useSecurity";
import { LoginHistoryCard } from "../LoginHistoryCard";
import { SessionsCard } from "../SessionsCard";

const sessionsUrl = "/api/settings/security/sessions";
const historyUrl = "/api/settings/security/login-history";
const sessionsKey = ["security-sessions"];
const historyKey = ["security-login-history"];
const sessionsWaiting = "Waiting for a connection to load active sessions.";
const historyWaiting = "Waiting for a connection to load login history.";
const noSessions = "No active sessions found.";
const noHistory = "No login history found.";
const bulkRevoke = "Revoke All Others";
const revokeFirefox = "Revoke session for Firefox on Windows";
const time = "2026-07-05T13:00:00.000Z";
const currentSession: Session = {
  id: "current-session", deviceName: "Desktop", deviceType: "desktop", browser: "Chrome", os: "Windows",
  ipAddress: null, location: null, isCurrent: true, isTrusted: false, lastActiveAt: time, createdAt: time,
};
const trustedSession: Session = {
  ...currentSession, id: "trusted-session", browser: "Firefox", isCurrent: false, isTrusted: true,
};
const historyEntry: LoginHistoryEntry = {
  id: "login-1", loginTime: time, deviceName: null, ipAddress: null, location: "Lusaka", success: true, failureReason: null,
};

function renderCards(cards: ReactNode, staleTime = 0) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime } } });
  render(<QueryClientProvider client={client}>{cards}</QueryClientProvider>);
  return client;
}

describe("offline security reads", () => {
  let wasOnline: boolean;
  beforeEach(() => { wasOnline = onlineManager.isOnline(); });
  afterEach(() => {
    cleanup();
    onlineManager.setOnline(wasOnline);
    vi.unstubAllGlobals();
  });

  it.each(["populated", "empty"] as const)("loads %s security lists after a cold offline mount", async (result) => {
    const reply = Promise.withResolvers<void>();
    const fetcher = vi.fn(async (url: RequestInfo | URL) => {
      await reply.promise;
      if (url === sessionsUrl) return Response.json({ data: { sessions: result === "populated" ? [currentSession, trustedSession] : [] } });
      if (url === historyUrl) return Response.json({ data: { history: result === "populated" ? [historyEntry] : [] } });
      throw new Error(`Unexpected request: ${String(url)}`);
    });
    vi.stubGlobal("fetch", fetcher);
    onlineManager.setOnline(false);
    const client = renderCards(<><SessionsCard /><LoginHistoryCard /></>);

    await waitFor(() => {
      expect(client.getQueryState(sessionsKey)?.fetchStatus).toBe("paused");
      expect(client.getQueryState(historyKey)?.fetchStatus).toBe("paused");
    });
    expect(screen.getByText(sessionsWaiting)).toHaveAttribute("role", "status");
    expect(screen.getByText(historyWaiting)).toHaveAttribute("role", "status");
    expect(screen.queryByText(noSessions)).not.toBeInTheDocument();
    expect(screen.queryByText(noHistory)).not.toBeInTheDocument();
    expect(fetcher).not.toHaveBeenCalled();

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(screen.queryByText(noSessions)).not.toBeInTheDocument();
    expect(screen.queryByText(noHistory)).not.toBeInTheDocument();
    await act(async () => { reply.resolve(); });

    if (result === "populated") {
      expect(await screen.findByText("Successful login")).toBeVisible();
      expect(await screen.findByText("Current", { exact: true })).toBeVisible();
      expect(screen.getByText("Current", { exact: true }).parentElement).toHaveTextContent("Chrome on Windows");
      expect(screen.getByText("Trusted", { exact: true }).parentElement).toHaveTextContent("Firefox on Windows");
      expect(screen.getByRole("button", { name: revokeFirefox })).toBeEnabled();
      expect(screen.queryByRole("button", { name: /revoke session for Chrome/ })).not.toBeInTheDocument();
    } else {
      expect(await screen.findByText(noSessions)).toBeVisible();
      expect(await screen.findByText(noHistory)).toBeVisible();
      expect(screen.queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
    }
    expect(screen.queryByText(sessionsWaiting)).not.toBeInTheDocument();
    expect(screen.queryByText(historyWaiting)).not.toBeInTheDocument();
    expect(fetcher.mock.calls.map(([url]) => url).sort()).toEqual([historyUrl, sessionsUrl]);
  });

  it("withdraws cached revoke controls during a paused refresh and restores them after Retry succeeds", async () => {
    const refresh = Promise.withResolvers<Response>();
    const sessionResponse = () => Response.json({ data: { sessions: [currentSession, trustedSession] } });
    const fetcher = vi.fn(async (_url: RequestInfo | URL) => sessionResponse())
      .mockResolvedValueOnce(sessionResponse()).mockReturnValueOnce(refresh.promise);
    vi.stubGlobal("fetch", fetcher);
    onlineManager.setOnline(true);
    const client = renderCards(<SessionsCard />);
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: bulkRevoke }));
    expect(screen.getByRole("alertdialog", { name: "Revoke all other sessions?" })).toBeVisible();

    await act(async () => {
      onlineManager.setOnline(false);
      void client.invalidateQueries({ queryKey: sessionsKey });
    });
    expect(await screen.findByText(sessionsWaiting)).toHaveAttribute("role", "status");
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledTimes(1);

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(fetcher).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();
    await act(async () => { refresh.resolve(new Response(null, { status: 503 })); });
    expect(await screen.findByRole("alert")).toHaveTextContent("Active sessions could not be loaded.");
    expect(screen.queryByText(noSessions)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /revoke/i })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Retry loading sessions" }));
    expect(await screen.findByRole("button", { name: revokeFirefox })).toBeEnabled();
    expect(screen.getByRole("button", { name: bulkRevoke })).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(fetcher.mock.calls.map(([url]) => url)).toEqual([sessionsUrl, sessionsUrl, sessionsUrl]);
  });

  it.each(["disconnect", "device click", "bulk confirmation"] as const)(
    "withdraws revoke controls from idle cached sessions on offline %s without replaying a revoke",
    async (scenario) => {
      const fetcher = vi.fn(async (_url: RequestInfo | URL) => Response.json({ data: { sessions: [currentSession, trustedSession] } }));
      vi.stubGlobal("fetch", fetcher);
      onlineManager.setOnline(true);
      const client = renderCards(<SessionsCard />, Infinity);
      const user = userEvent.setup();
      const device = await screen.findByRole("button", { name: revokeFirefox });
      expect(client.getQueryState(sessionsKey)?.fetchStatus).toBe("idle");
      await user.click(screen.getByRole("button", { name: bulkRevoke }));
      const dialog = screen.getByRole("alertdialog", { name: "Revoke all other sessions?" });
      const confirm = within(dialog).getByRole("button", { name: /^Revoke All$/ });

      act(() => {
        onlineManager.setOnline(false);
        if (scenario === "device click") device.click();
        if (scenario === "bulk confirmation") confirm.click();
      });
      expect(screen.getByText("You're offline. Reconnect to revoke sessions.")).toHaveAttribute("role", "status");
      expect(client.getQueryState(sessionsKey)?.fetchStatus).toBe("idle");
      expect(dialog).not.toBeInTheDocument();
      expect(device).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: bulkRevoke })).not.toBeInTheDocument();
      expect(screen.getByText("Chrome on Windows")).toBeVisible();
      expect(client.getMutationCache().getAll()).toEqual([]);

      await act(async () => { onlineManager.setOnline(true); });
      expect(await screen.findByRole("button", { name: revokeFirefox })).toBeEnabled();
      expect(screen.getByRole("button", { name: bulkRevoke })).toBeEnabled();
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
      expect(client.getMutationCache().getAll()).toEqual([]);
      expect(fetcher.mock.calls.map(([url]) => url)).toEqual([sessionsUrl]);
    },
  );
});
