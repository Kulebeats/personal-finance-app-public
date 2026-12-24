import { useEffect, useState } from "react";
import { QueryClientProvider, type QueryClient } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import type { HouseholdMemberDto } from "@shared/household-members";
import type { SessionStatus } from "@shared/session-status";
import { OwnerFilter } from "@/components/OwnerFilter";
import { OwnerSelector } from "@/components/OwnerSelector";
import { SessionProvider, useSession } from "@/contexts/SessionContext";
import { ConsentGate } from "@/features/ai/components/ConsentGate";
import { useHouseholdMembers, type RuleAction } from "@/hooks/use-settings";
import { BudgetRolloverSetting } from "@/pages/settings/sections/HouseholdSection/components/BudgetRolloverSetting";
import { ActionCard } from "@/pages/settings/sections/RulesSection/components/ActionCard";

const membersKey = ["householdMembers"];
const owner = { id: "actor", email: "actor@example.test", displayName: "Signed actor" };
const session: SessionStatus = { state: "ready", subject: owner, household: { id: "household", role: "owner" } };
const ownerRow = { userId: owner.id, name: owner.displayName, role: "owner", joinedAt: null } satisfies HouseholdMemberDto;
const previousPeer = { userId: "peer", name: "Previous roster peer", role: "member", joinedAt: null } satisfies HouseholdMemberDto;
const currentPeer = { ...previousPeer, name: "Current roster peer" };
const consent = { consentGiven: false, consentDate: null, consentVersion: null, currentVersion: "2.0", needsReconsent: false };

function Consumers() {
  const { data: members = [] } = useHouseholdMembers();
  const [assignee, setAssignee] = useState<string | null>(previousPeer.userId);
  const [filter, setFilter] = useState<string | null>(previousPeer.userId);
  const [rule, setRule] = useState<RuleAction>({ type: "set_owner", value: previousPeer.userId, enabled: true });

  return (
    <>
      <section aria-label="Assignment">
        <OwnerSelector value={assignee} onChange={setAssignee} aria-label="Assignment owner" />
        <output data-testid="assignee">{assignee ?? "shared"}</output>
      </section>
      <section aria-label="Account filter">
        <OwnerFilter value={filter} onChange={setFilter} />
        <output data-testid="filter">{filter ?? "shared"}</output>
      </section>
      <section aria-label="Rule action">
        <ActionCard
          action={rule}
          onUpdate={(update) => setRule((current) => ({ ...current, ...update }))}
          onRemove={() => undefined}
          categories={[]}
          merchants={[]}
          goals={[]}
          members={members.map(({ userId, name }) => ({ id: userId, name }))}
        />
        <output data-testid="rule">{rule.value}</output>
      </section>
      <section aria-label="Rollover"><BudgetRolloverSetting /></section>
      <section aria-label="AI consent"><ConsentGate consent={consent} /></section>
    </>
  );
}

function SignedConsumers({ onClient }: { onClient: (client: QueryClient) => void }) {
  const { lifetime } = useSession();
  useEffect(() => {
    if (lifetime) onClient(lifetime.client);
  }, [lifetime, onClient]);
  if (!lifetime) return null;
  return <QueryClientProvider client={lifetime.client}><Consumers /></QueryClientProvider>;
}

const success = (data: unknown) => Response.json({ success: true, data });
const retryName = "Retry loading household members";
const region = (name: string) => within(screen.getByRole("region", { name }));
const select = (name: string) => region(name).getByRole("combobox");
const choices = ["Assignment", "Account filter", "Rule action"] as const;
const rollover = () => region("Rollover").queryByRole("switch", { name: "Roll over unspent budget" });
const enableAi = () => region("AI consent").queryByRole("button", { name: "Enable Thandi" });

async function mountConsumers() {
  window.history.replaceState({}, "", "/settings/household");
  const client = Promise.withResolvers<QueryClient>();
  const sessionRefresh = Promise.withResolvers<Response>();
  const warmRead = Promise.withResolvers<Response>();
  const retryRead = Promise.withResolvers<Response>();
  const rosterRequests: Array<{ subject: string | null; household: string | null }> = [];
  const writes: Array<{ method: string; url: string }> = [];
  let sessionRequests = 0;

  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (method !== "GET") {
      writes.push({ method, url });
      throw new Error(`Unexpected write: ${method} ${url}`);
    }

    switch (url) {
      case "/api/auth/session":
        sessionRequests += 1;
        return sessionRequests === 1 ? success(session) : sessionRefresh.promise;
      case "/api/settings/profile":
        return success({ profile: { id: owner.id } });
      case "/api/settings/preferences":
        return success({ preferences: { autoRolloverBudget: true } });
      case "/api/household/members": {
        const headers = new Headers(init?.headers);
        rosterRequests.push({ subject: headers.get("x-capital-subject"), household: headers.get("x-capital-household") });
        if (rosterRequests.length === 1) return success({ members: [ownerRow, previousPeer] });
        return rosterRequests.length === 2 ? warmRead.promise : retryRead.promise;
      }
      default:
        throw new Error(`Unexpected read: ${url}`);
    }
  }));
  // Flush session bootstrap and its React effects before reading the client.
  await act(async () => {
    render(<SessionProvider><SignedConsumers onClient={client.resolve} /></SessionProvider>);
  });
  return { client: client.promise, sessionRefresh, warmRead, retryRead, rosterRequests, writes, sessionRequests: () => sessionRequests };
}

function expectSelectionsPreserved() {
  for (const draft of ["assignee", "filter", "rule"]) {
    expect(screen.getByTestId(draft)).toHaveTextContent(/^peer$/);
  }
}

function expectWithheld() {
  expect(screen.queryAllByText(previousPeer.name, { exact: false })).toHaveLength(0);
  expect(select("Assignment")).toHaveTextContent("Selected owner unavailable");
  expect(select("Account filter")).toHaveTextContent("Selected owner unavailable");
  expect(select("Rule action")).toHaveTextContent("Selected member unavailable");
  expect(rollover()).not.toBeInTheDocument();
  expect(region("Rollover").getByText("On", { exact: true })).toBeInTheDocument();
  expect(enableAi()).not.toBeInTheDocument();
  expectSelectionsPreserved();
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

it.each([
  { name: "503", response: () => Response.json({ success: false }, { status: 503 }) },
  { name: "408", response: () => Response.json({ success: false }, { status: 408 }) },
  { name: "429", response: () => Response.json({ success: false }, { status: 429 }) },
  { name: "unreadable success", response: () => new Response("<html>unexpected roster body</html>") },
])("keeps the warm roster across a $name failure and retries without a write", async ({ response }) => {
  const user = userEvent.setup();
  const fixture = await mountConsumers();
  const client = await fixture.client;

  function expectLastRoster() {
    for (const name of choices) expect(select(name)).toHaveTextContent(previousPeer.name);
    expect(rollover()).toBeEnabled();
    expect(rollover()).toBeChecked();
    expect(enableAi()).toBeEnabled();
    expectSelectionsPreserved();
  }

  await waitFor(expectLastRoster);
  act(() => { void client.refetchQueries({ queryKey: membersKey, exact: true }); });
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(2));
  expectLastRoster();
  await act(async () => fixture.warmRead.resolve(response()));

  const retry = await region("Assignment").findByRole("button", { name: retryName });
  expectLastRoster();
  for (const regionName of ["Account filter", "Rollover", "AI consent"]) {
    expect(region(regionName).getByRole("button", { name: retryName })).toBeEnabled();
  }
  await user.click(retry);
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(3));
  expect(retry).toBeDisabled();
  expectLastRoster();

  await act(async () => fixture.retryRead.resolve(success({
    members: [{ ...ownerRow, role: "member" }, currentPeer],
  })));
  await waitFor(() => {
    for (const name of choices) expect(select(name)).toHaveTextContent(currentPeer.name);
    expect(rollover()).toBeDisabled();
    expect(enableAi()).not.toBeInTheDocument();
  });
  expect(screen.queryAllByRole("button", { name: retryName })).toHaveLength(0);
  expectSelectionsPreserved();
  expect(fixture.sessionRequests()).toBe(1);
  expect(fixture.writes).toEqual([]);
});

it.each([
  { status: 403, code: "FORBIDDEN", recoveredRole: "member", openMenu: "Assignment" },
  { status: 404, code: "NOT_FOUND", recoveredRole: "admin", openMenu: "Rule action" },
] as const)("withholds warm roster controls after $status and restores only the proven role on Retry", async ({
  status, code, recoveredRole, openMenu,
}) => {
  const user = userEvent.setup();
  const fixture = await mountConsumers();
  const client = await fixture.client;
  await waitFor(() => {
    for (const name of choices) expect(select(name)).toHaveTextContent(previousPeer.name);
    expect(rollover()).toBeEnabled();
    expect(rollover()).toBeChecked();
    expect(enableAi()).toBeEnabled();
  });

  await user.click(select(openMenu));
  expect(await screen.findByRole("option", { name: /Previous roster peer/ })).toBeInTheDocument();
  act(() => { void client.refetchQueries({ queryKey: membersKey, exact: true }); });
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(2));
  await act(async () => fixture.warmRead.resolve(Response.json({
    success: false, error: { code, message: "Synthetic roster refusal" },
  }, { status })));

  try {
    await waitFor(() => expect(fixture.sessionRequests()).toBe(status === 403 ? 2 : 1));
    await waitFor(expectWithheld);
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(client.getQueryState(membersKey)?.status).toBe("error");
    expect(client.getQueryData(membersKey)).toEqual([ownerRow, previousPeer]);
  } finally {
    await act(async () => fixture.sessionRefresh.resolve(success(session)));
  }

  await user.click(select("Account filter"));
  for (const label of ["My Transactions", "Shared Only", "All Transactions"]) {
    expect(screen.getByRole("option", { name: label })).toBeInTheDocument();
  }
  expect(screen.queryByRole("option", { name: /Previous roster peer/ })).not.toBeInTheDocument();
  await user.keyboard("{Escape}");
  expectSelectionsPreserved();

  await user.click(region("Assignment").getByRole("button", { name: retryName }));
  await waitFor(() => expect(fixture.rosterRequests).toHaveLength(3));
  expect(region("Assignment").getByRole("button", { name: retryName })).toBeDisabled();
  expectWithheld();

  await act(async () => fixture.retryRead.resolve(success({
    members: [{ ...ownerRow, role: recoveredRole }, currentPeer],
  })));
  await waitFor(() => {
    for (const name of choices) expect(select(name)).toHaveTextContent(currentPeer.name);
    expect(rollover()).toBeChecked();
    if (recoveredRole === "admin") {
      expect(rollover()).toBeEnabled();
      expect(enableAi()).toBeEnabled();
    } else {
      expect(rollover()).toBeDisabled();
      expect(enableAi()).not.toBeInTheDocument();
    }
  });
  expect(screen.queryAllByRole("button", { name: retryName })).toHaveLength(0);
  expectSelectionsPreserved();
  expect(fixture.rosterRequests).toEqual(Array.from({ length: 3 }, () => ({ subject: owner.id, household: "household" })));
  expect(fixture.writes).toEqual([]);
});
