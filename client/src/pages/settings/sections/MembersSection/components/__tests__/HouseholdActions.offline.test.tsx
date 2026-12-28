import { MutationCache, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { createDataQueryClient } from "@/lib/queryClient";
import { LeaveHouseholdButton } from "../LeaveHouseholdButton";
import { TransferOwnershipAction } from "../TransferOwnershipAction";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const actions = [
  {
    trigger: "Leave household",
    dialog: "Leave this household?",
    confirm: "Leave",
    render: () => <LeaveHouseholdButton currentUserRole="member" />,
    url: "/api/household/leave",
    body: undefined,
  },
  {
    trigger: "Make New Owner the owner",
    dialog: "Transfer ownership?",
    confirm: "Transfer ownership",
    render: () => <TransferOwnershipAction memberUserId="new-owner" memberName="New Owner" />,
    url: "/api/household/transfer-ownership",
    body: { newOwnerId: "new-owner" },
  },
];
const actor = { subject: "fixture-member", household: "fixture-household" };

describe.each(actions)("$trigger offline protection", (action) => {
  let client: QueryClient;
  let wasOnline: boolean;
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url === "/api/csrf-token") return Response.json({ csrfToken: "fixture-csrf" });
    if (url === action.url && init?.method === "POST") return Response.json({ success: true, data: {} });
    throw new Error("Unexpected membership request");
  });

  beforeEach(() => {
    wasOnline = onlineManager.isOnline();
    onlineManager.setOnline(true);
    clearCsrfToken();
    fetcher.mockClear();
    vi.stubGlobal("fetch", fetcher);
    const operation = createOperationLifetime(actor);
    activateOperationLifetime(operation);
    client = createDataQueryClient(undefined, operation);
  });

  afterEach(() => {
    cleanup();
    client.clear();
    retireOperationLifetime();
    clearCsrfToken();
    vi.restoreAllMocks();
    onlineManager.setOnline(wasOnline);
    vi.unstubAllGlobals();
  });

  const trigger = () => screen.getByRole("button", { name: action.trigger });
  const dialog = () => screen.queryByRole("alertdialog", { name: action.dialog });

  function mount() {
    return render(<QueryClientProvider client={client}>{action.render()}</QueryClientProvider>);
  }

  async function open(user: ReturnType<typeof userEvent.setup>) {
    await user.click(trigger());
    const opened = await screen.findByRole("alertdialog", { name: action.dialog });
    return within(opened).getByRole("button", { name: action.confirm });
  }

  function expectNoAttempt() {
    expect(fetcher).not.toHaveBeenCalled();
    expect(client.getMutationCache().getAll()).toHaveLength(0);
  }

  async function reconnect() {
    await act(async () => {
      onlineManager.setOnline(true);
      await client.resumePausedMutations();
    });
  }

  it("dismisses the confirmation on disconnect and submits only a fresh online confirmation", async () => {
    const user = userEvent.setup();
    mount();
    const staleConfirm = await open(user);
    expect(staleConfirm).toBeEnabled();

    const browserOnline = vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
    await act(async () => {
      staleConfirm.click();
      onlineManager.setOnline(false);
    });
    expect(dialog()).not.toBeInTheDocument();
    expect(trigger()).toBeDisabled();
    expect(trigger()).toHaveAccessibleDescription(/offline.*reconnect/i);
    expect(screen.getByRole("status")).toHaveTextContent(/offline/i);
    expectNoAttempt();

    browserOnline.mockRestore();
    await reconnect();
    expect(dialog()).not.toBeInTheDocument();
    expect(trigger()).toBeEnabled();
    expectNoAttempt();

    await user.click(await open(user));
    await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state.status).toBe("success"));
    const posts = fetcher.mock.calls.filter(([url]) => url === action.url);
    expect(posts).toHaveLength(1);
    const [, init] = posts[0];
    expect(init?.method).toBe("POST");
    expect(init?.body ? JSON.parse(String(init.body)) : undefined).toEqual(action.body);
    const headers = new Headers(init?.headers);
    expect(headers.get("X-Capital-Subject")).toBe(actor.subject);
    expect(headers.get("X-Capital-Household")).toBe(actor.household);
    expect(headers.get("X-CSRF-Token")).toBe("fixture-csrf");
  });

  it("rejects an old confirmation after a disconnect and reconnect in the same event batch", async () => {
    const user = userEvent.setup();
    const view = mount();
    const staleConfirm = await open(user);

    await act(async () => {
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
      staleConfirm.click();
    });
    expect(dialog()).not.toBeInTheDocument();
    expectNoAttempt();
    view.unmount();
    await reconnect();
    expectNoAttempt();
  });

  it("refuses a disconnect just before dispatch without leaving a paused mutation", async () => {
    client = new QueryClient({
      mutationCache: new MutationCache({ onMutate: () => { onlineManager.setOnline(false); } }),
      defaultOptions: { mutations: { retry: 1, retryDelay: 0 } },
    });
    const user = userEvent.setup();
    const view = mount();
    await user.click(await open(user));

    await waitFor(() => expect(client.getMutationCache().getAll()[0]?.state).toMatchObject({
      status: "error",
      isPaused: false,
      failureCount: 1,
      error: expect.objectContaining({ message: expect.stringMatching(/internet connection/i) }),
    }));
    expect(fetcher).not.toHaveBeenCalled();
    view.unmount();
    await reconnect();
    expect(fetcher).not.toHaveBeenCalled();
  });
});
