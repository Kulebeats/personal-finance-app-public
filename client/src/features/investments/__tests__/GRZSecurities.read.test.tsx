import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { SessionStatus } from "@shared/session-status";
import { grzKeys, type GrzBond, type GrzTBill } from "@/hooks/useGrzSecurities";
import { setHouseholdCalendarTimeZone } from "@/lib/calendarZone";
import { clearCsrfToken } from "@/lib/csrf";
import {
  activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime,
} from "@/lib/operation-lifetime";
import { GRZSecurities } from "../components/GRZSecurities";

const identity = vi.hoisted(() => ({ current: null as {
  status: SessionStatus;
  lifetime: { key: string; operation: OperationLifetime; client: QueryClient };
} | null }));
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => identity.current }));

const subject = "11111111-1111-4111-8111-111111111111";
const household = "22222222-2222-4222-8222-222222222222";
const accountId = "33333333-3333-4333-8333-333333333333";
const receiptAccountId = "44444444-4444-4444-8444-444444444444";
const custodyAccount = { id: accountId, householdId: household, name: "Synthetic custody", currency: "ZMW",
  type: "savings", balance: "0.00", initialBalance: "0.00", ownerUserId: null,
  isAsset: true, isPrivate: false, isArchived: false, isHidden: false, displayOrder: 0,
  createdAt: "2026-03-12", updatedAt: "2026-03-12" };
const receiptAccount = { ...custodyAccount, id: receiptAccountId, name: "Synthetic receipt account" };
const money = (amount: string) => ({ amount, currency: "ZMW" });
const bond: GrzBond = {
  id: "synthetic-bond", accountId, bondName: "Synthetic bond", isin: "ZM0000000001", tenorYears: 5,
  faceValue: money("1000.01"), purchasePrice: money("950.00"), purchaseDate: "2026-03-12", purchaseYield: null,
  couponRate: "0.1899", couponFrequency: 2, maturityDate: "2031-03-12", status: "active", createdAt: "2026-03-12",
  payments: [{ id: "synthetic-coupon", paymentDate: "2031-03-12", paymentType: "coupon", status: "scheduled",
    grossAmount: money("50.00"), withholdingTax: money("7.50"), netAmount: money("42.50"), actualPaymentDate: null }],
};
const bill: GrzTBill = {
  id: "synthetic-bill", accountId, tbillName: "Synthetic bill", isin: null, tenorDays: 182,
  faceValue: money("200.02"), purchasePrice: money("190.00"), discountAmount: money("10.02"),
  purchaseDate: "2026-03-12", purchaseYield: "0.1", maturityDate: "2026-09-10", status: "active", createdAt: "2026-03-12",
};
const dueBill: GrzTBill = {
  ...bill, id: "55555555-5555-4555-8555-555555555555", tbillName: "Bill awaiting receipt", status: "awaiting_receipt",
  faceValue: money("100.00"), purchasePrice: money("90.00"), discountAmount: money("10.00"),
  maturityNetProceeds: money("98.50"), maturityWithholdingTax: money("1.50"),
};
const tabs = { bonds: "Government Bonds", tbills: "Treasury Bills" } as const;
const titles = { total: "GRZ value held (ZMW)", bonds: "Active bond face value (ZMW)", tbills: "T-bill value held (ZMW)" };
const emptyRows = {
  bonds: 'No bonds found. Click "Add Security" to record one.',
  tbills: 'No T-Bills found. Click "Add Security" to record one.',
};
const listCases = [
  { key: "bonds", other: "tbills", noun: /government bonds/i, malformed: null },
  { key: "tbills", other: "bonds", noun: /treasury bills/i, malformed: { items: [] } },
] as const;

const envelope = (data: unknown) => Response.json({ success: true, data });
const refused = (status: 403 | 503 = 503) => Response.json({ success: false, error: {
  code: status === 403 ? "FORBIDDEN" : "SERVICE_UNAVAILABLE", message: "Synthetic list refusal",
} }, { status });
const loadedRows = { bonds: [bond], tbills: [bill, dueBill] };

function setup(focusRefetch?: keyof typeof tabs) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  if (focusRefetch) client.setQueryDefaults(grzKeys[focusRefetch](), { refetchOnWindowFocus: "always" });
  const operation = createOperationLifetime({ subject, household });
  activateOperationLifetime(operation);
  identity.current = {
    status: { state: "ready", subject: { id: subject, email: "grz@example.invalid", displayName: "Synthetic" },
      household: { id: household, role: "owner" } },
    lifetime: { key: "synthetic-grz", operation, client },
  };
  const lists = {
    bonds: vi.fn(async () => envelope(loadedRows.bonds)),
    tbills: vi.fn(async () => envelope(loadedRows.tbills)),
  };
  const fetcher = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    if ((init?.method ?? "GET") !== "GET") throw new Error(`Unexpected write to ${path}`);
    if (path === "/api/grz/bonds") return lists.bonds();
    if (path === "/api/grz/tbills") return lists.tbills();
    if (path === "/api/accounts") return envelope(focusRefetch ? [custodyAccount, receiptAccount] : []);
    if (path === "/api/csrf-token") return Response.json({ csrfToken: "grz-read-fixture-token" });
    if (path === "/api/settings/display") return envelope({ settings: { userId: subject, currency: "USD", numberFormat: "US" } });
    throw new Error(`Unexpected GET ${path}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const mount = () => render(<QueryClientProvider client={client}><GRZSecurities /></QueryClientProvider>);
  return { client, lists, mount, user: userEvent.setup(), fetcher };
}

let previousOnline: boolean;
beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  focusManager.setFocused(undefined);
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-09-10T22:30:00Z"));
  setHouseholdCalendarTimeZone("Africa/Lusaka");
  clearCsrfToken();
});

afterEach(() => {
  cleanup();
  if (identity.current) {
    const { operation, client } = identity.current.lifetime;
    retireOperationLifetime(operation);
    client.clear();
  }
  identity.current = null;
  onlineManager.setOnline(previousOnline);
  focusManager.setFocused(undefined);
  setHouseholdCalendarTimeZone(null);
  clearCsrfToken();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function card(key: keyof typeof titles) {
  const element = screen.getByText(titles[key], { exact: true }).closest<HTMLElement>(".rounded-xl");
  if (!element) throw new Error(`Missing summary card: ${titles[key]}`);
  return within(element);
}

function expectUnavailable(key: "bonds" | "tbills") {
  expect(card(key).getByText("Unavailable", { exact: true })).toBeVisible();
  expect(card(key).queryByText(/\bactive (bonds|t-bills)\b/i)).not.toBeInTheDocument();
  expect(card("total").getByText("Unavailable", { exact: true })).toBeVisible();
}

function expectHealthy(key: "bonds" | "tbills") {
  const [amount, count] = key === "bonds" ? ["K1,000.01", "1 Active Bonds"] : ["K298.52", "1 Active T-Bills, 1 awaiting receipt"];
  expect(card(key).getByText(amount)).toBeVisible();
  expect(card(key).getByText(count)).toBeVisible();
}

function listAlert(root: HTMLElement, noun: RegExp) {
  const matching = within(root).getAllByRole("alert", { hidden: true })
    .filter(alert => noun.test(alert.textContent ?? ""));
  expect(matching).toHaveLength(1);
  return matching[0];
}

async function refocus() {
  await act(async () => {
    focusManager.setFocused(false);
    focusManager.setFocused(true);
  });
}

async function openBankDraft(key: keyof typeof tabs, user: ReturnType<typeof userEvent.setup>) {
  if (key === "bonds") {
    await user.click(screen.getByRole("button", { name: `Record acquisition evidence for ${bond.bondName}` }));
    const dialog = await screen.findByRole("dialog", { name: "Record acquisition evidence" });
    const reference = await within(dialog).findByRole("textbox", { name: "Source reference" });
    const principal = within(dialog).getByRole("textbox", { name: "Principal cost (ZMW)" });
    await user.type(reference, "Synthetic custody statement");
    await user.type(principal, "925.25");
    return () => {
      expect(dialog).toBeVisible();
      expect(reference).toBeVisible();
      expect(reference).toHaveValue("Synthetic custody statement");
      expect(principal).toHaveValue("925.25");
    };
  }

  await user.click(screen.getByRole("button", { name: "Confirm receipt" }));
  const popover = screen.getByRole("dialog");
  const form = within(popover);
  const date = form.getByLabelText("Date the bank credited it");
  const credited = form.getByRole("checkbox", { name: "The bank credited ZMW 98.50" });
  const receiving = form.getByRole("combobox", { name: "Receiving account" });
  await form.findByRole("option", { name: receiptAccount.name });
  await user.selectOptions(receiving, receiptAccountId);
  fireEvent.change(date, { target: { value: dueBill.maturityDate } });
  await user.click(credited);
  return () => {
    expect(popover).toBeVisible();
    expect(date).toBeVisible();
    expect(date).toHaveValue(dueBill.maturityDate);
    expect(receiving).toHaveValue(receiptAccountId);
    expect(credited).toBeChecked();
  };
}

it.each(listCases)("recovers an initial $key refusal with a targeted GET and leaves the healthy list usable", async ({ key, other, noun }) => {
  const { lists, mount, user, fetcher } = setup();
  const pending = Promise.withResolvers<Response>();
  const healthy = Promise.withResolvers<Response>();
  lists[key].mockReturnValueOnce(pending.promise);
  lists[other].mockReturnValueOnce(healthy.promise);
  mount();
  expect(screen.getByText("Loading GRZ Securities...")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await act(async () => {
    pending.resolve(refused());
    healthy.resolve(envelope(loadedRows[other]));
  });

  expect(await screen.findByRole("alert")).toHaveTextContent(noun);
  expectUnavailable(key);
  await waitFor(() => expectHealthy(other));
  expect(screen.getByRole("tab", { name: "Goals & Projection" })).toBeEnabled();
  await user.click(screen.getByRole("tab", { name: tabs[key] }));
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  expect(screen.queryByText(emptyRows[key])).not.toBeInTheDocument();

  await user.click(screen.getByRole("tab", { name: tabs[other] }));
  if (key === "bonds") {
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeVisible();
  } else {
    expect(screen.getByRole("button", { name: "Schedule" })).toBeVisible();
    await user.click(screen.getByRole("tab", { name: "Payment Ladder" }));
    expect(screen.getByRole("row", { name: /Synthetic bond/ })).toBeVisible();
  }

  await user.click(screen.getByRole("button", { name: "Add Security" }));
  const add = key === "bonds" ? "Government Bond" : "Treasury Bill";
  await user.click(screen.getByRole("menuitem", { name: add }));
  expect(await screen.findByRole("dialog", { name: `Add ${add}` })).toBeVisible();
  await user.keyboard("{Escape}");

  await user.click(screen.getByRole("tab", { name: tabs[key] }));
  await user.click(within(screen.getByRole("alert")).getByRole("button", { name: /retry/i }));
  await waitFor(() => expect(card("total").getByText("K1,298.53")).toBeVisible());
  expectHealthy(key);
  expect(screen.getByRole("table")).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(lists[key]).toHaveBeenCalledTimes(2);
  expect(lists[other]).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});

it("keeps the Treasury Bills tab selected while a failed first bond read recovers during the first bill read", async () => {
  const { client, lists, mount, user } = setup();
  const retryBonds = Promise.withResolvers<Response>();
  const firstBills = Promise.withResolvers<Response>();
  lists.bonds.mockResolvedValueOnce(refused()).mockReturnValueOnce(retryBonds.promise);
  lists.tbills.mockReturnValueOnce(firstBills.promise);
  mount();

  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/government bonds/i);
  expect(client.getQueryState(grzKeys.tbills())?.fetchStatus).toBe("fetching");
  await user.click(screen.getByRole("tab", { name: tabs.tbills }));
  await user.click(within(alert).getByRole("button", { name: /retry/i }));
  await waitFor(() => {
    expect(lists.bonds).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", { name: /retry government bonds/i })).toBeDisabled();
  });
  expect(screen.getByRole("tab", { name: tabs.tbills })).toHaveAttribute("aria-selected", "true");

  await act(async () => retryBonds.resolve(envelope(loadedRows.bonds)));
  await waitFor(() => expectHealthy("bonds"));
  expect(client.getQueryState(grzKeys.tbills())?.fetchStatus).toBe("fetching");
  expect(screen.getByRole("tab", { name: tabs.tbills })).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByText(emptyRows.tbills)).not.toBeInTheDocument();

  await act(async () => firstBills.resolve(envelope(loadedRows.tbills)));
  expect(await screen.findByRole("row", { name: /Synthetic bill/ })).toBeVisible();
  expect(screen.getByRole("tab", { name: tabs.tbills })).toHaveAttribute("aria-selected", "true");
  expect(lists.tbills).toHaveBeenCalledTimes(1);
});

it("keeps a typed add draft and the selected tab when both cold paused lists start fetching on reconnect", async () => {
  const { client, lists, mount, user } = setup();
  onlineManager.setOnline(false);
  const firstBonds = Promise.withResolvers<Response>();
  const firstBills = Promise.withResolvers<Response>();
  lists.bonds.mockReturnValueOnce(firstBonds.promise);
  lists.tbills.mockReturnValueOnce(firstBills.promise);
  mount();
  await waitFor(() => {
    expect(client.getQueryState(grzKeys.bonds())?.fetchStatus).toBe("paused");
    expect(client.getQueryState(grzKeys.tbills())?.fetchStatus).toBe("paused");
  });
  expect(lists.bonds).not.toHaveBeenCalled();
  expect(lists.tbills).not.toHaveBeenCalled();

  const treasuryTab = screen.getByRole("tab", { name: tabs.tbills });
  await user.click(treasuryTab);
  await user.click(screen.getByRole("button", { name: "Add Security" }));
  await user.click(screen.getByRole("menuitem", { name: "Treasury Bill" }));
  const dialog = () => screen.getByRole("dialog", { name: "Add Treasury Bill" });
  const draft = "Bill draft before reconnect";
  await user.type(within(dialog()).getByRole("textbox", { name: "T-Bill Name" }), draft);

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => {
    expect(lists.bonds).toHaveBeenCalledTimes(1);
    expect(lists.tbills).toHaveBeenCalledTimes(1);
  });
  expect(client.getQueryState(grzKeys.bonds())?.fetchStatus).toBe("fetching");
  expect(client.getQueryState(grzKeys.tbills())?.fetchStatus).toBe("fetching");
  expect(await screen.findByText("Loading GRZ Securities...")).toBeInTheDocument();
  expect(treasuryTab).toBeInTheDocument();
  expect(treasuryTab).toHaveAttribute("aria-selected", "true");
  expect(within(dialog()).getByRole("textbox", { name: "T-Bill Name" })).toHaveValue(draft);

  await act(async () => {
    firstBonds.resolve(envelope(loadedRows.bonds));
    firstBills.resolve(envelope(loadedRows.tbills));
  });
  await waitFor(() => expect(card("total").getByText("K1,298.53")).toBeInTheDocument());
  expect(within(dialog()).getByRole("textbox", { name: "T-Bill Name" })).toHaveValue(draft);
  await user.keyboard("{Escape}");
  expect(screen.getByRole("tab", { name: tabs.tbills })).toHaveAttribute("aria-selected", "true");
  expect(screen.getByRole("row", { name: /Synthetic bill/ })).toBeVisible();
});

it.each(listCases)("withholds warm $key rows after a 403 and through a failed retry", async ({ key, other, noun }) => {
  const { client, lists, mount, user } = setup();
  const view = mount();
  await screen.findByText("K1,298.53");
  const tab = screen.getByRole("tab", { name: tabs[key] });
  if (key === "bonds") {
    await user.click(screen.getByRole("tab", { name: "Payment Ladder" }));
    expect(screen.getByRole("row", { name: /Synthetic bond/ })).toBeVisible();
    await user.click(tab);
    expect(screen.getByRole("button", { name: /Record acquisition evidence/ })).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Schedule" }));
    expect(await screen.findByRole("dialog", { name: `Payment Schedule: ${bond.bondName}` })).toBeVisible();
  } else {
    await user.click(tab);
    expect(screen.getByRole("button", { name: "Confirm receipt" })).toBeVisible();
  }

  lists[key].mockResolvedValueOnce(refused(403));
  const queryKey = grzKeys[key]();
  await act(async () => { await client.invalidateQueries({ queryKey, exact: true }); });
  await waitFor(() => expect(listAlert(view.container, noun)).not.toHaveTextContent(/last loaded/i));
  expect(client.getQueryState(queryKey)?.status).toBe("error");
  expect(client.getQueryState(queryKey)?.error).toMatchObject({ status: 403 });
  expect(client.getQueryData(queryKey)).toMatchObject(key === "bonds" ? { items: [bond] } : [bill, dueBill]);
  const expectWithdrawn = () => {
    expectUnavailable(key);
    expectHealthy(other);
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /schedule|record acquisition evidence|confirm receipt/i }))
      .not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { name: /payment schedule/i })).not.toBeInTheDocument();
  };
  expectWithdrawn();
  if (key === "bonds") {
    await user.click(screen.getByRole("tab", { name: "Payment Ladder" }));
    expect(screen.queryByRole("row", { name: /Synthetic bond/ })).not.toBeInTheDocument();
    expect(screen.queryByText("No upcoming payments found.")).not.toBeInTheDocument();
    await user.click(tab);
  }

  lists[key].mockResolvedValueOnce(refused());
  await user.click(within(listAlert(view.container, noun)).getByRole("button", { name: /retry/i }));
  await waitFor(() => {
    expect(client.getQueryState(queryKey)?.error).toMatchObject({ status: 503 });
    const alert = listAlert(view.container, noun);
    expect(alert).not.toHaveTextContent(/last loaded/i);
    expect(within(alert).getByRole("button", { name: /retry/i })).toBeEnabled();
    expectWithdrawn();
  });

  lists[key].mockResolvedValueOnce(envelope([]));
  await user.click(within(listAlert(view.container, noun)).getByRole("button", { name: /retry/i }));
  expect(await screen.findByText(emptyRows[key])).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(card(key).getByText("K0.00")).toBeVisible();
  expectHealthy(other);
  expect(lists[key]).toHaveBeenCalledTimes(4);
  expect(lists[other]).toHaveBeenCalledTimes(1);
});

it.each(listCases)("keeps a typed $key form open through a transient refocus failure and recovery", async ({
  key, other, noun,
}) => {
  const { client, lists, mount, user, fetcher } = setup(key);
  const view = mount();
  await screen.findByText("K1,298.53");
  await user.click(screen.getByRole("tab", { name: tabs[key] }));
  const table = screen.getByRole("table");
  if (key === "bonds") expect(within(table).getByRole("button", { name: "Schedule" })).toBeVisible();
  const expectDraft = await openBankDraft(key, user);
  expectDraft();
  expect(lists[key]).toHaveBeenCalledTimes(1);
  const receiptSubmit = () => within(screen.getByRole("dialog")).getByRole("button", { name: "Confirm receipt" });
  if (key === "tbills") expect(receiptSubmit()).toBeEnabled();

  lists[key].mockResolvedValueOnce(refused());
  await refocus();
  await waitFor(() => expect(listAlert(view.container, noun)).toHaveTextContent(/last loaded/i));
  expect(lists[key]).toHaveBeenCalledTimes(2);
  expect(client.getQueryState(grzKeys[key]())?.error).toMatchObject({ status: 503 });
  const expectStaleRead = () => {
    expectUnavailable(key);
    expectHealthy(other);
    expect(table).toBeInTheDocument();
    if (key === "bonds") expect(within(table).queryByText("Schedule", { exact: true })).not.toBeInTheDocument();
    expectDraft();
    if (key === "tbills") expect(receiptSubmit()).toBeDisabled();
  };
  const expectStaleReceiptBlocked = async () => {
    if (key !== "tbills") return;
    const form = receiptSubmit().closest("form");
    if (!form) throw new Error("The preserved T-bill form is missing");
    await act(async () => { fireEvent.submit(form); });
    const receiptRequests = fetcher.mock.calls.filter(([input]) =>
      /\/api\/csrf-token|\/confirm-receipt$/.test(String(input)),
    );
    expect(receiptRequests).toHaveLength(0);
    expect(client.getMutationCache().getAll()).toHaveLength(0);
    expectDraft();
  };
  expectStaleRead();
  await expectStaleReceiptBlocked();
  expect(within(listAlert(view.container, noun)).getByRole("button", { hidden: true })).toBeEnabled();

  // A modal blocks interaction with controls behind it. Retry via the real
  // return-to-window path again so the open draft stays the subject of the test.
  const recovery = Promise.withResolvers<Response>();
  lists[key].mockReturnValueOnce(recovery.promise);
  await refocus();
  await waitFor(() => {
    expect(lists[key]).toHaveBeenCalledTimes(3);
    const alert = listAlert(view.container, noun);
    expect(alert).toHaveTextContent(/last loaded/i);
    expect(within(alert).getByRole("button", { hidden: true })).toBeDisabled();
    expectStaleRead();
  });
  await expectStaleReceiptBlocked();

  await act(async () => recovery.resolve(envelope(loadedRows[key])));
  await waitFor(() => expect(card("total").getByText("K1,298.53")).toBeVisible());
  expectHealthy(key);
  expect(table).toBeInTheDocument();
  expectDraft();
  if (key === "tbills") expect(receiptSubmit()).toBeEnabled();
  expect(within(view.container).queryByText(/last loaded/i)).not.toBeInTheDocument();
  expect(lists[other]).toHaveBeenCalledTimes(1);
  expect(lists[key]).toHaveBeenCalledTimes(3);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});

it.each(listCases)("retires the open $key draft on a focus refusal and never reopens it on recovery", async ({
  key, other, noun,
}) => {
  const { client, lists, mount, user, fetcher } = setup(key);
  const view = mount();
  await screen.findByText("K1,298.53");
  await user.click(screen.getByRole("tab", { name: tabs[key] }));
  const rowName = new RegExp(key === "bonds" ? bond.bondName : dueBill.tbillName);
  expect(screen.getByRole("row", { name: rowName })).toBeVisible();
  const expectDraft = await openBankDraft(key, user);
  expectDraft();
  const portal = screen.getByRole("dialog");
  const fieldName = key === "bonds" ? "Source reference" : "Date the bank credited it";
  const expectDraftGone = () => {
    expect(portal).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog", { hidden: true })).not.toBeInTheDocument();
    expect(screen.queryByLabelText(fieldName)).not.toBeInTheDocument();
  };
  const queryKey = grzKeys[key]();

  for (const status of [403, 503] as const) {
    lists[key].mockResolvedValueOnce(refused(status));
    if (status === 403) await refocus();
    else await user.click(within(listAlert(view.container, noun)).getByRole("button", { name: /retry/i }));
    await waitFor(() => {
      expect(client.getQueryState(queryKey)?.error).toMatchObject({ status });
      expect(listAlert(view.container, noun)).not.toHaveTextContent(/last loaded/i);
      expect(within(view.container).queryByRole("table", { hidden: true })).not.toBeInTheDocument();
      expectDraftGone();
      expectUnavailable(key);
      expectHealthy(other);
    });
  }
  expect(client.getQueryData(queryKey)).toMatchObject(key === "bonds" ? { items: [bond] } : [bill, dueBill]);

  lists[key].mockResolvedValueOnce(envelope(loadedRows[key]));
  await user.click(within(listAlert(view.container, noun)).getByRole("button", { name: /retry/i }));
  expect(await screen.findByRole("row", { name: rowName })).toBeVisible();
  expect(client.getQueryState(queryKey)?.status).toBe("success");
  expectDraftGone();
  expect(lists[key]).toHaveBeenCalledTimes(4);
  expect(lists[other]).toHaveBeenCalledTimes(1);
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(fetcher.mock.calls.every(([, init]) => (init?.method ?? "GET") === "GET")).toBe(true);
});

it.each(listCases)("treats malformed $key data as unavailable until a genuine empty response", async ({ key, other, noun, malformed }) => {
  const { lists, mount, user } = setup();
  lists[key].mockResolvedValueOnce(envelope(malformed)).mockResolvedValueOnce(envelope([]));
  mount();
  expect(await screen.findByRole("alert")).toHaveTextContent(noun);
  expectUnavailable(key);
  await waitFor(() => expectHealthy(other));
  await user.click(screen.getByRole("tab", { name: tabs[key] }));
  expect(screen.queryByRole("table")).not.toBeInTheDocument();
  expect(screen.queryByText(emptyRows[key])).not.toBeInTheDocument();
  await user.click(within(screen.getByRole("alert")).getByRole("button", { name: /retry/i }));
  expect(await screen.findByText(emptyRows[key])).toBeVisible();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(card(key).getByText("K0.00")).toBeVisible();
  expect(lists[key]).toHaveBeenCalledTimes(2);
  expect(lists[other]).toHaveBeenCalledTimes(1);
});

it("preserves the last cent in both large ZMW subtotals and the combined value", async () => {
  const { lists, mount } = setup();
  const faces = Array.from({ length: 11 }, (_, index) => money(index === 10 ? "9000000000000.01" : "9000000000000.00"));
  lists.bonds.mockResolvedValueOnce(envelope(faces.map((faceValue, index) => ({ ...bond, faceValue, id: `bond-${index}` }))));
  lists.tbills.mockResolvedValueOnce(envelope(faces.map((faceValue, index) => ({ ...bill, faceValue, id: `bill-${index}` }))));
  mount();
  await screen.findByText("K198,000,000,000,000.02");
  for (const key of ["bonds", "tbills"] as const) {
    expect(card(key).getByText("K99,000,000,000,000.01", { exact: true })).toBeVisible();
  }
  expect(card("total").getByText("K198,000,000,000,000.02", { exact: true })).toBeVisible();
});
