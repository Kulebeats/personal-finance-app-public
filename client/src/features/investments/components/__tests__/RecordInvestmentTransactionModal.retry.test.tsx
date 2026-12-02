import { webcrypto } from "node:crypto";
import type { ReactNode } from "react";
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MutationCache, QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Holding } from "@/hooks/useInvestments";
import { investmentKeys } from "@/hooks/investments/keys";
import { useCreateInvestmentTransaction } from "@/hooks/investments/useTransactions";
import { clearCsrfToken } from "@/lib/csrf";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime, StaleOperationError, type OperationLifetime } from "@/lib/operation-lifetime";
import { createDataQueryClient, retireDataClient } from "@/lib/queryClient";
import { RecordInvestmentTransactionModal } from "../RecordInvestmentTransactionModal";

const mocks = vi.hoisted(() => ({
  scope: null as { key: string; client: QueryClient; operation: OperationLifetime } | null,
  toast: vi.fn(),
}));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => ({
  status: { state: "ready", subject: { id: subject }, household: { id: holding.householdId, role: "owner" } },
  lifetime: mocks.scope,
}) }));
vi.mock("@/hooks/use-settings", () => ({ useDisplaySettings: () => ({ data: { currency: "ZMW", numberFormat: "US" } }) }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: mocks.toast }) }));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const subject = "11f26665-6cb0-44ec-aa5f-36c7211b4514";
const securityId = "91c15e4a-e9f9-4b91-a701-548df359f3ac";
const holding: Holding = {
  id: "8e12838d-3a99-4b4b-8a03-709dfefa6121",
  householdId: "b39d33e3-b277-4e26-8961-81bb8a08e40d",
  accountId: "67b86265-6891-418f-bec4-bdcc17f2517c",
  securityId, quantity: "2",
  costBasis: null, costBasisZmw: null, acquiredDate: null, acquisitionFxRate: null, createdAt: "", updatedAt: "",
  security: { id: securityId, symbol: "ABC", name: "Synthetic instrument", type: "stock", currency: "USD",
    exchange: null, isOffshore: false, sector: null, cusipIsin: null, currentPrice: "20.00", lastPriceUpdate: null,
    withholdingTaxRate: "0.00", createdAt: "", updatedAt: "" },
};
const date = "2026-03-14";
const tradePath = "/api/investments/transactions";
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), {
  status, headers: { "Content-Type": "application/json" },
});
const acknowledged = (id = "dc19462b-48e4-492e-87c6-5ed2e43be732") => json({ success: true, data: { id } }, 201);
const refused = () => json({ success: false, error: { code: "VALIDATION_ERROR", message: "Review the trade terms." } }, 422);
const PREWRITE = "manual_trade_prewrite_refusal_v1";
const insufficient = "Insufficient shares for this trade.";
const quantityReview = "Review the trade quantity.";
const rejection = (status: number, code: string, message: string,
  details?: { outcome: string; idempotencyKey: unknown }) => json({ success: false, error: { code, message, details } }, status);

let posts: Record<string, unknown>[];
let postHeaders: Headers[];
let respond: () => Promise<Response>;

beforeEach(() => {
  posts = [];
  postHeaders = [];
  mocks.toast.mockClear();
  respond = async () => acknowledged();
  clearCsrfToken();
  vi.stubGlobal("crypto", webcrypto);
  const operation = createOperationLifetime({ subject, household: holding.householdId });
  activateOperationLifetime(operation);
  mocks.scope = { key: String(operation.id), client: createDataQueryClient(undefined, operation), operation };

  // Use the actual mutation and request serializer. Only the transport is simulated.
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === "/api/csrf-token") return json({ csrfToken: "synthetic-csrf" });
    if (String(input) === tradePath && init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      postHeaders.push(new Headers(init.headers));
      return respond();
    }
    throw new Error(`Unexpected investment request: ${init?.method ?? "GET"} ${String(input)}`);
  }));
});

afterEach(() => {
  cleanup();
  retireOperationLifetime(mocks.scope?.operation);
  if (mocks.scope) retireDataClient(mocks.scope.client);
  mocks.scope = null;
  clearCsrfToken();
  sessionStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

function mount() {
  const onSuccess = vi.fn();
  let instance = 0;
  const tree = (source: Holding) => (
    <QueryClientProvider client={mocks.scope!.client}>
      <RecordInvestmentTransactionModal key={instance} holding={source} onSuccess={onSuccess}>
        <button>Record activity</button>
      </RecordInvestmentTransactionModal>
    </QueryClientProvider>
  );
  const view = render(tree(holding));
  return {
    onSuccess,
    updateHolding: (source: Holding) => view.rerender(tree(source)),
    remount: () => {
      instance++;
      view.rerender(tree(holding));
    },
  };
}

async function openTrade(user: ReturnType<typeof userEvent.setup>, type: "Buy" | "Sell") {
  await user.click(screen.getByRole("button", { name: "Record activity" }));
  const form = within(screen.getByRole("dialog"));
  await user.click(form.getByRole("button", { name: type }));
  for (const [label, value] of [["Quantity", "1.5"], ["Price per Share", "0.6667"],
    ["Trade fee", "0.01"], ["Transaction Date", date]]) {
    fireEvent.change(form.getByLabelText(label), { target: { value } });
  }
  return form.getByRole("button", { name: `Record ${type}` });
}

function loseFirstReply() {
  const lost = new TypeError("Synthetic trade acknowledgement lost");
  const report = console.error.bind(console);
  vi.spyOn(console, "error").mockImplementation((...args) => {
    if (!args.includes(lost)) report(...args);
  });
  respond = async () => {
    respond = async () => acknowledged();
    throw lost;
  };
}

function expectOriginalTrade(type: "buy" | "sell", amount: string) {
  expect(posts).toHaveLength(1);
  expect.soft(posts[0]).toMatchObject({
    accountId: holding.accountId, holdingId: holding.id, securityId: holding.securityId,
    type, transactionDate: date, currency: "USD", quantity: "1.5",
    price: "0.6667", fees: "0.01", amount, idempotencyKey: expect.stringMatching(uuid),
  });
}

const retryButton = () => within(screen.getByRole("dialog")).findByRole("button", { name: /^Retry\b/i });

it.each([
  [409, "CONFLICT", insufficient],
  [400, "VALIDATION_ERROR", quantityReview],
] as const)("leaves the original sale draft editable after a matching first pre-write refusal (%i)", async (status, code, message) => {
  respond = async () => rejection(status, code, message, { outcome: PREWRITE, idempotencyKey: posts[0].idempotencyKey });
  const { onSuccess } = mount();
  const user = userEvent.setup();
  await user.click(await openTrade(user, "Sell"));
  await waitFor(() => expect(posts).toHaveLength(1));
  expectOriginalTrade("sell", "0.99");
  const editor = within(screen.getByRole("dialog"));
  const save = await editor.findByRole("button", { name: "Record Sell" });
  const price = editor.getByLabelText("Price per Share");
  expect(price).toHaveValue(0.6667);
  expect(price).toBeEnabled();
  const quantity = editor.getByLabelText("Quantity");
  expect(quantity).toHaveValue(1.5);
  expect(editor.queryByRole("button", { name: /^Retry\b/i })).not.toBeInTheDocument();
  expect(onSuccess).not.toHaveBeenCalled();

  fireEvent.change(quantity, { target: { value: "1" } });
  respond = async () => acknowledged();
  await user.click(save);
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(posts).toHaveLength(2);
  expect(posts[1]).toEqual({ ...posts[0], quantity: "1", amount: "0.66", idempotencyKey: expect.stringMatching(uuid) });
  expect(posts[1].idempotencyKey).not.toBe(posts[0].idempotencyKey);
});

it("keeps the same trade after ambiguity even when a later refusal matches the original key", async () => {
  loseFirstReply();
  const { onSuccess } = mount();
  const user = userEvent.setup();
  await user.click(await openTrade(user, "Sell"));
  const firstRetry = await retryButton();
  expectOriginalTrade("sell", "0.99");

  respond = async () => rejection(409, "CONFLICT", insufficient, { outcome: PREWRITE, idempotencyKey: posts.at(-1)?.idempotencyKey });
  await user.click(firstRetry);
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]).toEqual(posts[0]);
  const retryAgain = await retryButton();
  expect(screen.queryByRole("button", { name: "Record Sell" })).not.toBeInTheDocument();
  expect(onSuccess).not.toHaveBeenCalled();

  respond = async () => acknowledged();
  await user.click(retryAgain);
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(posts).toEqual([posts[0], posts[0], posts[0]]);
});

it.each([
  { reason: "an unmarked validation error", status: 400, code: "VALIDATION_ERROR", message: quantityReview, proof: null },
  { reason: "an unmarked insufficient-shares conflict", status: 409, code: "CONFLICT", message: insufficient, proof: null },
  { reason: "an insufficient-shares conflict for another key", status: 409, code: "CONFLICT", message: insufficient, proof: "wrong key" },
  { reason: "a validation error for another key", status: 400, code: "VALIDATION_ERROR", message: quantityReview, proof: "wrong key" },
  { reason: "a different outcome", status: 400, code: "VALIDATION_ERROR", message: quantityReview, proof: "wrong outcome" },
  { reason: "a proof on an unsupported status", status: 422, code: "VALIDATION_ERROR", message: quantityReview, proof: "matching" },
  { reason: "a mismatched HTTP status and code", status: 400, code: "CONFLICT", message: quantityReview, proof: "matching" },
] as const)("retains the original sale after $reason", async ({ status, code, message, proof }) => {
  respond = async () => rejection(status, code, message, proof ? {
    outcome: proof === "wrong outcome" ? "different_outcome" : PREWRITE,
    idempotencyKey: proof === "wrong key" ? "f97579f6-cbb5-4533-97f8-5ffa24d12456" : posts[0].idempotencyKey,
  } : undefined);
  const { onSuccess } = mount();
  const user = userEvent.setup();
  await user.click(await openTrade(user, "Sell"));
  await waitFor(() => expect(posts).toHaveLength(1));
  expectOriginalTrade("sell", "0.99");
  const retry = await retryButton();
  expect(screen.queryByRole("button", { name: "Record Sell" })).not.toBeInTheDocument();
  expect(onSuccess).not.toHaveBeenCalled();

  respond = async () => acknowledged();
  await user.click(retry);
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(posts).toEqual([posts[0], posts[0]]);
});

it("retries an unacknowledged buy unchanged and gives a later identical buy a new key", async () => {
  loseFirstReply();
  const { onSuccess } = mount();
  const user = userEvent.setup();
  await user.click(await openTrade(user, "Buy"));
  await waitFor(() => expect(posts).toHaveLength(1));
  expectOriginalTrade("buy", "1.01");
  const retry = await retryButton();
  expect(onSuccess).not.toHaveBeenCalled();

  await user.click(retry);
  await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  expect(posts).toEqual([posts[0], posts[0]]);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  respond = async () => acknowledged("70e6e3ff-fa4a-4c02-bb57-edde4450953f");
  await user.click(await openTrade(user, "Buy"));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(2));
  expect(posts).toHaveLength(3);
  const { idempotencyKey: original, ...originalTerms } = posts[0];
  const { idempotencyKey: fresh, ...freshTerms } = posts[2];
  expect(freshTerms).toEqual(originalTerms);
  expect(fresh).toMatch(uuid);
  expect(fresh).not.toBe(original);
});

it("retries the frozen sale after a holding refresh and applies the new limit to a fresh sale", async () => {
  loseFirstReply();
  const { onSuccess, updateHolding } = mount();
  const user = userEvent.setup();
  await user.click(await openTrade(user, "Sell"));
  await waitFor(() => expect(posts).toHaveLength(1));
  expectOriginalTrade("sell", "0.99");
  await retryButton();
  expect(onSuccess).not.toHaveBeenCalled();

  // Simulate a later holdings read after the server applied the original sale.
  updateHolding({ ...holding, quantity: "0.5" });
  const retry = await retryButton();
  expect(retry).toBeEnabled();
  await user.click(retry);
  await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  expect(posts).toEqual([posts[0], posts[0]]);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  const fresh = await openTrade(user, "Sell");
  expect(fresh).toBeDisabled();
  await user.click(fresh);
  expect(posts).toHaveLength(2);
});

it("admits only one trade when the submit button is activated twice before render", async () => {
  const pending = Promise.withResolvers<void>();
  respond = async () => {
    await pending.promise;
    return acknowledged();
  };
  const { onSuccess } = mount();
  const user = userEvent.setup();
  const save = await openTrade(user, "Buy");
  const client = mocks.scope!.client;
  try {
    await act(async () => { fireEvent.click(save); fireEvent.click(save); });
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(onSuccess).not.toHaveBeenCalled();
  } finally {
    await act(async () => pending.resolve());
    await waitFor(() => expect(client.isMutating()).toBe(0));
  }
  await waitFor(() => expect(onSuccess).toHaveBeenCalledTimes(1));
  expect(posts).toHaveLength(1);
});

it("keeps an unconfirmed trade after close and remount, and starts another only on request", async () => {
  respond = async () => json({ success: true, data: {} }, 201);
  const { onSuccess, remount } = mount();
  const user = userEvent.setup();
  await user.click(await openTrade(user, "Buy"));
  await retryButton();
  expectOriginalTrade("buy", "1.01");
  expect(onSuccess).not.toHaveBeenCalled();

  await user.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Cancel" }));
  await user.click(screen.getByRole("button", { name: "Record activity" }));
  expect(await retryButton()).toBeEnabled();
  expect(posts).toHaveLength(1);
  remount();
  await user.click(screen.getByRole("button", { name: "Record activity" }));
  expect(screen.queryByRole("button", { name: "Record Buy" })).not.toBeInTheDocument();
  await user.click(await retryButton());
  await waitFor(() => expect(posts).toHaveLength(2));
  expect(posts[1]).toEqual(posts[0]);
  expect(onSuccess).not.toHaveBeenCalled();

  await retryButton();
  await user.click(screen.getByRole("button", { name: "Start another trade" }));
  const editor = within(screen.getByRole("dialog"));
  expect(editor.getByLabelText("Quantity")).toHaveValue(null);
  expect(editor.getByRole("button", { name: "Record Buy" })).toBeDisabled();
  await user.click(editor.getByRole("button", { name: "Cancel" }));
  respond = async () => acknowledged();
  await user.click(await openTrade(user, "Buy"));
  await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
  expect(posts).toHaveLength(3);
  expect(posts[2].idempotencyKey).not.toBe(posts[0].idempotencyKey);
});

it("retires unresolved terms before the same holding opens in a new session", async () => {
  loseFirstReply();
  const storedKeys = Object.keys(sessionStorage);
  const { onSuccess, remount } = mount();
  const user = userEvent.setup();
  await user.click(await openTrade(user, "Buy"));
  await retryButton();
  const previous = mocks.scope!;
  retireOperationLifetime(previous.operation);
  retireDataClient(previous.client);
  const operation = createOperationLifetime({ subject, household: holding.householdId });
  activateOperationLifetime(operation);
  mocks.scope = { key: String(operation.id), client: createDataQueryClient(undefined, operation), operation };
  remount();

  await user.click(screen.getByRole("button", { name: "Record activity" }));
  const editor = within(screen.getByRole("dialog"));
  expect(editor.getByLabelText("Quantity")).toHaveValue(null);
  expect(editor.queryByRole("button", { name: /^Retry\b/i })).not.toBeInTheDocument();
  expect(posts).toHaveLength(1);
  expect(onSuccess).not.toHaveBeenCalled();
  expect(Object.keys(sessionStorage)).toEqual(storedKeys);
});

const queryProvider = (client: QueryClient) => ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const order = {
  accountId: holding.accountId, holdingId: holding.id, securityId, type: "buy", transactionDate: date,
  currency: "USD", quantity: "1.5", price: "0.6667", fees: "0.01", amount: "1.01",
  idempotencyKey: "f97579f6-cbb5-4533-97f8-5ffa24d12456",
};
const income = { accountId: holding.accountId, holdingId: holding.id, securityId, type: "dividend",
  transactionDate: date, amount: "1.00", currency: "USD" };

it.each(["success", "failure"] as const)("suppresses plain-client trade callbacks after the original lifetime retires (%s)", async outcome => {
  const gate = Promise.withResolvers<void>();
  // The cache callback runs after mutationFn but before the hook callback.
  const pause = vi.fn(() => gate.promise);
  const client = new QueryClient({ mutationCache: new MutationCache(outcome === "success" ? { onSuccess: pause } : { onError: pause }) });
  const invalidate = vi.spyOn(client, "invalidateQueries");
  if (outcome === "failure") respond = async () => refused();
  const original = mocks.scope!.operation;
  const replacement = createOperationLifetime({ subject: "replacement-subject", household: "replacement-household" });
  const { result, unmount } = renderHook(() => useCreateInvestmentTransaction(original), { wrapper: queryProvider(client) });
  const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onSettled: vi.fn() };
  let attempt: Promise<unknown> | undefined;
  act(() => {
    if (outcome === "success") result.current.mutate(order, callbacks);
    else attempt = result.current.mutateAsync(order, callbacks).catch((error: unknown) => error);
  });
  try {
    await waitFor(() => expect(pause).toHaveBeenCalledOnce());
    expect(posts).toEqual([order]);
    activateOperationLifetime(replacement);
  } finally {
    await act(async () => { gate.resolve(); await attempt; });
    await waitFor(() => expect(client.isMutating()).toBe(0));
    retireOperationLifetime(replacement);
    unmount();
    client.clear();
  }
  expect.soft(invalidate).not.toHaveBeenCalled();
  expect.soft(mocks.toast).not.toHaveBeenCalled();
  expect.soft(callbacks.onSuccess).not.toHaveBeenCalled();
  expect.soft(callbacks.onError).not.toHaveBeenCalled();
  expect(callbacks.onSettled).not.toHaveBeenCalled();
});

it("declines locally when a no-argument hook dispatches without a verified operation", async () => {
  retireOperationLifetime(mocks.scope!.operation);
  const client = new QueryClient();
  const { result, unmount } = renderHook(() => useCreateInvestmentTransaction(), { wrapper: queryProvider(client) });
  try {
    let failure: unknown;
    await act(async () => { failure = await result.current.mutateAsync(income).catch((error: unknown) => error); });
    expect.soft(posts).toEqual([]);
    expect(failure).toBeInstanceOf(StaleOperationError);
  } finally {
    unmount();
    client.clear();
  }
});

it("takes verified authority at dispatch for a no-argument hook mounted before activation", async () => {
  retireOperationLifetime(mocks.scope!.operation);
  const client = new QueryClient();
  const { result, unmount } = renderHook(() => useCreateInvestmentTransaction(), { wrapper: queryProvider(client) });
  const operation = createOperationLifetime({ subject, household: holding.householdId });
  activateOperationLifetime(operation);
  const callbacks = { onSuccess: vi.fn(), onError: vi.fn(), onSettled: vi.fn() };
  try {
    await act(async () => { await result.current.mutateAsync(income, callbacks); });
    expect(posts).toEqual([income]);
    expect(postHeaders.map(headers => ({ subject: headers.get("X-Capital-Subject"), household: headers.get("X-Capital-Household") })))
      .toEqual([{ subject, household: holding.householdId }]);
    expect(callbacks.onSuccess).toHaveBeenCalledOnce();
    expect(callbacks.onSuccess.mock.calls[0].slice(0, 2)).toEqual([expect.objectContaining({ success: true }), income]);
    expect(callbacks.onSettled).toHaveBeenCalledOnce();
    expect(callbacks.onError).not.toHaveBeenCalled();
  } finally {
    retireOperationLifetime(operation);
    unmount();
    client.clear();
  }
});

it.each(["lost", "malformed"] as const)("refreshes active investment reads after a %s acknowledgement and keeps the original retry", async failure => {
  if (failure === "lost") loseFirstReply();
  else respond = async () => json({ success: true, data: {} }, 201);
  const client = mocks.scope!.client;
  const keys = [investmentKeys.holdings("ZMW"), investmentKeys.portfolioSummary("ZMW"),
    investmentKeys.transactions({ holdingId: holding.id })];
  const observers = keys.map(queryKey => {
    const read = vi.fn().mockResolvedValueOnce("before trade").mockResolvedValue("refreshed");
    const observer = new QueryObserver(client, { queryKey, queryFn: read, staleTime: Infinity });
    return { observer, stop: observer.subscribe(() => {}) };
  });
  try {
    await waitFor(() => {
      for (const { observer } of observers) expect(observer.getCurrentResult().data).toBe("before trade");
    });
    const { onSuccess } = mount();
    const user = userEvent.setup();
    await user.click(await openTrade(user, "Buy"));
    const retry = await retryButton();
    expectOriginalTrade("buy", "1.01");
    expect(onSuccess).not.toHaveBeenCalled();
    for (const { observer } of observers) expect.soft(observer.getCurrentResult().data).toBe("refreshed");
    const dialog = within(screen.getByRole("dialog"));
    expect.soft(dialog.queryByText(/check your transaction history/i)).not.toBeInTheDocument();
    expect.soft(dialog.queryByText(/check your holdings/i)).toBeVisible();

    respond = async () => acknowledged();
    await user.click(retry);
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(posts).toEqual([posts[0], posts[0]]);
  } finally {
    for (const { stop } of observers) stop();
  }
});

it("replaces a delayed first read after ambiguity and retries the same keyed order", async () => {
  loseFirstReply();
  const client = mocks.scope!.client;
  const first = Promise.withResolvers<{ amount: string; currency: string }>();
  const stale = { amount: "100.00", currency: "USD" };
  const fresh = { amount: "101.01", currency: "USD" };
  const aborted = vi.fn();
  const read = vi.fn().mockImplementationOnce(({ signal }: { signal: AbortSignal }) => {
    signal.addEventListener("abort", aborted, { once: true });
    return first.promise;
  }).mockResolvedValue(fresh);
  const observer = new QueryObserver(client, { queryKey: investmentKeys.portfolioSummary("USD"), queryFn: read });
  const stop = observer.subscribe(() => {});
  try {
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(observer.getCurrentResult().data).toBeUndefined();
    const { onSuccess } = mount();
    const user = userEvent.setup();
    await user.click(await openTrade(user, "Buy"));
    const retry = await retryButton();
    expectOriginalTrade("buy", "1.01");
    expect(onSuccess).not.toHaveBeenCalled();

    await act(async () => { first.resolve(stale); await first.promise; });
    await waitFor(() => expect(observer.getCurrentResult().isFetching).toBe(false));
    expect.soft(aborted).toHaveBeenCalledOnce();
    expect.soft(read).toHaveBeenCalledTimes(2);
    expect.soft(observer.getCurrentResult().data).toEqual(fresh);

    await user.click(retry);
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(posts).toEqual([posts[0], posts[0]]);
  } finally {
    stop();
    first.resolve(stale);
  }
});
