import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import { LoginHistoryCard } from "../LoginHistoryCard";
import { SessionsCard } from "../SessionsCard";

const securityHooks = vi.hoisted(() => ({
  useLoginHistory: vi.fn(),
  useSessions: vi.fn(),
  useRevokeSession: vi.fn(() => ({ mutate: vi.fn(), isPending: false })),
  useRevokeAllOtherSessions: vi.fn(() => ({
    mutate: vi.fn(),
    isPending: false,
  })),
}));

vi.mock("@/hooks/useSecurity", () => securityHooks);

describe("security location rendering", () => {
  it("renders login-history location as escaped text", () => {
    const location = '<img src=x onerror="alert(1)">';
    securityHooks.useLoginHistory.mockReturnValue({
      data: [
        {
          id: "login-1",
          loginTime: "2026-07-05T13:00:00.000Z",
          deviceName: null,
          ipAddress: "203.0.113.7",
          location,
          success: true,
          failureReason: null,
        },
      ],
      isLoading: false,
    });

    const { container } = render(<LoginHistoryCard />);

    expect(container.textContent).toContain(location);
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders active-session location as escaped text", () => {
    const location = '<script>alert("xss")</script>';
    securityHooks.useSessions.mockReturnValue({
      data: [
        {
          id: "session-1",
          deviceName: "Desktop",
          deviceType: "desktop",
          browser: "Chrome",
          os: "Windows",
          ipAddress: "203.0.113.7",
          location,
          isTrusted: false,
          lastActiveAt: "2026-07-05T13:00:00.000Z",
          createdAt: "2026-07-05T12:00:00.000Z",
        },
      ],
      isLoading: false,
    });

    const { container } = render(<SessionsCard />);

    expect(container.textContent).toContain(location);
    expect(container.querySelector("script")).toBeNull();
  });
});

describe("security settings read states and session controls", () => {
  it.each([
    {
      Card: SessionsCard, query: securityHooks.useSessions, empty: "No active sessions found.",
      failed: "Active sessions could not be loaded.", retry: "Retry loading sessions",
    },
    {
      Card: LoginHistoryCard, query: securityHooks.useLoginHistory, empty: "No login history found.",
      failed: "Login history could not be loaded.", retry: "Retry loading login history",
    },
  ])("distinguishes a failed $retry request from an empty result", async ({ Card, query, empty, failed, retry }) => {
    const refetch = vi.fn();
    const user = userEvent.setup();
    query.mockReturnValue({ isLoading: false, isError: true, data: undefined, refetch });
    const { rerender } = render(<Card />);

    expect(screen.getByRole("alert")).toHaveTextContent(failed);
    expect(screen.queryByText(empty)).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: retry }));
    expect(refetch).toHaveBeenCalledTimes(1);

    query.mockReturnValue({ isLoading: false, isError: false, data: [], refetch });
    rerender(<Card />);
    expect(screen.getByText(empty)).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: retry })).not.toBeInTheDocument();
  });

  it("identifies a trusted session accurately and names the existing revoke action", async () => {
    const revoke = vi.fn();
    const user = userEvent.setup();
    securityHooks.useRevokeSession.mockReturnValueOnce({ mutate: revoke, isPending: false });
    const session = {
      deviceName: null, deviceType: null, os: "Windows", ipAddress: null, location: null,
      lastActiveAt: "2026-07-05T13:00:00.000Z", createdAt: "2026-07-05T12:00:00.000Z",
    };
    securityHooks.useSessions.mockReturnValue({
      data: [
        { ...session, id: "trusted-session", browser: "Chrome", isTrusted: true },
        { ...session, id: "other-session", browser: "Firefox", isTrusted: false },
      ],
      isLoading: false,
      isError: false,
    });
    render(<SessionsCard />);

    expect(screen.getByText("Trusted")).toBeInTheDocument();
    expect(screen.queryByText("Current")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Revoke session for Firefox on Windows" }));
    expect(revoke).toHaveBeenCalledExactlyOnceWith("other-session");
  });
});
