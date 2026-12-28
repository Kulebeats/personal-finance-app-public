/**
 * @vitest-environment jsdom
 *
 * ConsentGate — role-aware consent-first flow (spec UI-AI-002).
 * Admin/owner see the "Enable Thandi" action; members see a non-actionable
 * notice (POST /api/ai/consent is admin+ only and would 403).
 */
import { act, render, screen, waitFor } from "@testing-library/react";
import { onlineManager, type QueryClient } from "@tanstack/react-query";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConsentGate } from "../components/ConsentGate";
import {
  AI_ROUTES,
  bodyOf,
  consentAbsentFixture,
  createFetchRouter,
  createWrapper,
  jsonResponse,
} from "./chatTestUtils";
import type { UseQueryResult } from "@tanstack/react-query";
import type { HouseholdMember, UserProfile } from "@/hooks/use-settings";

// Role detection composes useProfile + useHouseholdMembers. Override just
// those two hooks; everything else in use-settings stays real (spread of the
// original module keeps the mock complete — repo single-worker gotcha).
const mockUseProfile = vi.fn();
const mockUseHouseholdMembers = vi.fn();

vi.mock("@/hooks/use-settings", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/hooks/use-settings")>();
  return {
    ...original,
    useProfile: (...args: []) => mockUseProfile(...args),
    useHouseholdMembers: (...args: []) => mockUseHouseholdMembers(...args),
  };
});

function asQueryResult<T>(data: T): UseQueryResult<T, Error> {
  return { data, isLoading: false, error: null } as UseQueryResult<T, Error>;
}

function stubRole(role: string | null): void {
  mockUseProfile.mockReturnValue(
    asQueryResult({ id: "u1" } as unknown as UserProfile),
  );
  const members: HouseholdMember[] = role
    ? [
        {
          id: "m1",
          householdId: "hh-1",
          userId: "u1",
          role,
          joinedAt: "2026-01-01T00:00:00.000Z",
          lastActiveAt: null,
          user: null,
        } as unknown as HouseholdMember,
      ]
    : [];
  mockUseHouseholdMembers.mockReturnValue(asQueryResult(members));
}

function renderGate(
  consent = consentAbsentFixture,
): ReturnType<typeof createFetchRouter> & { queryClient: QueryClient } {
  const router = createFetchRouter();
  router.install();
  const { queryClient, wrapper: Wrapper } = createWrapper();
  render(
    <Wrapper>
      <ConsentGate consent={consent} />
    </Wrapper>,
  );
  return { ...router, queryClient };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("ConsentGate", () => {
  it("shows the disclosure copy including the not-financial-advice notice", () => {
    stubRole("admin");
    renderGate();

    expect(screen.getByText(/not financial advice/i)).toBeInTheDocument();
    expect(
      screen.getByText(/revoke consent any time in Settings/i),
    ).toBeInTheDocument();
  });

  it("names both processors and does not promise every identifier is removed (R17)", () => {
    stubRole("admin");
    renderGate();

    expect(screen.getByText(/Anthropic Claude/)).toBeInTheDocument();
    expect(screen.getByText(/Google Gemini may process the request instead/i)).toBeInTheDocument();
    expect(screen.getByText(/questions you type can contain personal information/i)).toBeInTheDocument();
    expect(screen.queryByText(/personal identifiers are removed/i)).not.toBeInTheDocument();
  });

  it("lets an admin enable Thandi via POST /api/ai/consent", async () => {
    stubRole("admin");
    const router = renderGate();
    const consentRoute = router.on("POST", AI_ROUTES.consent, () =>
      jsonResponse({
        consentGiven: true,
        consentDate: "2026-07-17T10:00:00.000Z",
        consentVersion: "v2.0",
      }),
    );

    const enable = screen.getByRole("button", { name: /enable thandi/i });
    await userEvent.click(enable);

    await waitFor(() => expect(consentRoute.calls).toHaveLength(1));
    // Astra #255 r3: the grant names the disclosure version this gate shows.
    expect(bodyOf(consentRoute.calls[0])).toEqual({ consentGiven: true, consentVersion: "v2.0" });
    await waitFor(() => {
      expect(router.queryClient.getQueryData(["aiConsent"])).toMatchObject({
        consentGiven: true, consentVersion: "v2.0", needsReconsent: false,
      });
      expect(enable).toBeEnabled();
    });
  });

  it("shows the enable action for an owner too", () => {
    stubRole("owner");
    renderGate();

    expect(
      screen.getByRole("button", { name: /enable thandi/i }),
    ).toBeInTheDocument();
  });

  it("withholds a cached admin action after a failed profile refresh and offers a read retry", async () => {
    stubRole("admin");
    const refetch = vi.fn().mockResolvedValue(undefined);
    mockUseProfile.mockReturnValue({ ...asQueryResult({ id: "u1" }), isError: true, error: new Error("Profile unavailable"), refetch });
    const router = renderGate();
    const post = router.on("POST", AI_ROUTES.consent, () => jsonResponse({}));

    expect(screen.queryByRole("button", { name: "Enable Thandi" })).not.toBeInTheDocument();
    expect(screen.queryByText(/ask a household owner/i)).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry loading your profile" }));
    expect(refetch).toHaveBeenCalledOnce();
    expect(post.calls).toHaveLength(0);
  });

  it("requires a fresh click after reconnect and disables the action while the grant is pending", async () => {
    stubRole("owner");
    const wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(false);
    try {
      const router = renderGate();
      const grant = Promise.withResolvers<Response>();
      const post = router.on("POST", AI_ROUTES.consent, () => grant.promise);
      const enable = screen.getByRole("button", { name: "Enable Thandi" });
      expect(enable).toBeDisabled();
      expect(screen.getByText("Connect to the internet to change AI consent.")).toBeVisible();
      await userEvent.click(enable);

      act(() => onlineManager.setOnline(true));
      await waitFor(() => expect(enable).toBeEnabled());
      expect(post.calls).toHaveLength(0);
      await userEvent.click(enable);
      await waitFor(() => expect(post.calls).toHaveLength(1));
      await waitFor(() => expect(enable).toBeDisabled());
      await act(async () => grant.resolve(jsonResponse({
        consentGiven: true, consentDate: "2026-07-17T10:00:00.000Z", consentVersion: "v2.0",
      })));
      await waitFor(() => expect(enable).toBeEnabled());
    } finally { onlineManager.setOnline(wasOnline); }
  });

  it("holds an accepted role's grant while the current consent is being checked", async () => {
    stubRole("admin");
    const router = renderGate();
    const post = router.on("POST", AI_ROUTES.consent, () => jsonResponse({}));
    const read = Promise.withResolvers<typeof consentAbsentFixture>();
    const enable = screen.getByRole("button", { name: "Enable Thandi" });
    expect(enable).toBeEnabled();
    act(() => {
      router.queryClient.setQueryData(["aiConsent"], consentAbsentFixture);
      void router.queryClient.fetchQuery({ queryKey: ["aiConsent"], queryFn: () => read.promise });
    });
    await waitFor(() => expect(enable).toBeDisabled());
    await userEvent.click(enable);
    expect(post.calls).toHaveLength(0);
    await act(async () => read.resolve(consentAbsentFixture));
    await waitFor(() => expect(enable).toBeEnabled());
    expect(post.calls).toHaveLength(0);
  });

  it.each(["member", "view_only", "professional"])(
    "shows a non-actionable notice to a %s instead of a button",
    (role) => {
      stubRole(role);
      renderGate();

      expect(
        screen.queryByRole("button", { name: /enable thandi/i }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText(
          /ask a household owner or administrator to enable or disable ai processing/i,
        ),
      ).toBeInTheDocument();
    },
  );

  it("shows the re-consent variant when the disclosure version changed", () => {
    stubRole("admin");
    renderGate({
      ...consentAbsentFixture,
      consentGiven: true,
      consentVersion: "v0.9",
      needsReconsent: true,
    });

    expect(
      screen.getByText(/disclosure has been updated/i),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /enable thandi/i }),
    ).toBeInTheDocument();
  });
});
