import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { SessionStatus } from "@shared/session-status";
import { afterEach, beforeEach, expect, vi } from "vitest";
import { accountKeys } from "@/hooks/useAccounts";
import { grzKeys, useGrzBonds, useGrzTBills } from "@/hooks/useGrzSecurities";
import { clearCsrfToken, type Account } from "@/lib/api";
import {
  activateOperationLifetime, createOperationLifetime, retireOperationLifetime, type OperationLifetime,
} from "@/lib/operation-lifetime";
import { AddGrzBondModal } from "../AddGrzBondModal";
import { AddGrzTBillModal } from "../AddGrzTBillModal";

const identity = vi.hoisted(() => ({ current: null as {
  status: SessionStatus;
  lifetime: { key: string; operation: OperationLifetime; client: QueryClient };
} | null }));
export const entryToast = vi.fn();
vi.mock("@/contexts/SessionContext", () => ({ useSession: () => identity.current }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: entryToast }) }));

export const subject = "11111111-1111-4111-8111-111111111111";
export const household = "22222222-2222-4222-8222-222222222222";
export const account: Account = {
  id: "33333333-3333-4333-8333-333333333333", householdId: household, name: "Fixture cash",
  type: "cash", currency: "ZMW", balance: "300.00", initialBalance: "300.00", displayOrder: 0,
  isAsset: true, isArchived: false, isHidden: false, isPrivate: false,
  createdAt: "2025-01-01T00:00:00Z", updatedAt: "2025-01-01T00:00:00Z",
};
export const peer = "44444444-4444-4444-8444-444444444444";
export const ineligibleAccounts = ([
  { ...account, name: "Peer private", isPrivate: true, ownerUserId: peer },
  { ...account, name: "Foreign", householdId: peer },
  { ...account, name: "Hidden", isHidden: true },
  { ...account, name: "Archived", isArchived: true },
  { ...account, name: "Deleted", deletedAt: "2026-02-01T00:00:00Z" },
  { ...account, name: "Liability", isAsset: false, type: "loan" },
  { ...account, name: "Dollar", currency: "USD" },
] satisfies Account[]).map((row, index) => ({
  ...row, id: `33333333-3333-4333-8333-33333333333${(index + 4).toString(16)}`,
}));
const forms = {
  bond: { Modal: AddGrzBondModal, button: "Add Bond", select: "Custody account (optional)", name: "Bond Name",
    nameKey: "bondName", path: "/api/grz/bonds", price: "Purchase Price (ZMW)", listKey: grzKeys.bonds() },
  bill: { Modal: AddGrzTBillModal, button: "Add T-Bill", select: "Settlement account", name: "T-Bill Name",
    nameKey: "tbillName", path: "/api/grz/tbills", price: "Purchase Cost", listKey: grzKeys.tbills() },
} as const;
type Form = keyof typeof forms;
export const key = accountKeys.list();
export const draftName = "Fixture purchase";
export const csrf = (csrfToken = "fixture-token") => Response.json({ csrfToken });
export const json = (data: unknown, status = 200) => Response.json({ success: true, data }, { status });
export const refused = (status: number, code: string) => Response.json({ success: false, error: {
  code, message: "Synthetic internal diagnostic",
} }, { status });

function BondList() { useGrzBonds(); return null; }
function BillList() { useGrzTBills(); return null; }

type Read = () => Response | Promise<Response>;

export function setup(kind: Form, initialRead: Read = () => json([account]), initialSecuritiesRead?: Read) {
  const client = new QueryClient({ defaultOptions: {
    queries: { retry: false, refetchOnWindowFocus: false }, mutations: { retry: false },
  } });
  const operation = createOperationLifetime({ subject, household });
  activateOperationLifetime(operation);
  identity.current = {
    status: { state: "ready", subject: { id: subject, email: "fixture@example.invalid", displayName: "Fixture" },
      household: { id: household, role: "owner" } },
    lifetime: { key: "fixture-grz-entry", operation, client },
  };
  const config = forms[kind];
  const accountRead = vi.fn(initialRead);
  const tokenRead = vi.fn<Read>(() => csrf());
  const securitiesRead = vi.fn<Read>(() => json([]));
  if (initialSecuritiesRead) securitiesRead.mockImplementationOnce(initialSecuritiesRead);
  const success = vi.fn();
  const onOpenChange = vi.fn();
  const onPost = vi.fn<(data: Record<string, unknown>) => Response | Promise<Response>>(data => json({
    ...data, id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", householdId: household,
    isin: null, accountId: data.accountId ?? null, createdAt: "2026-03-12T00:00:00Z",
    purchaseYield: kind === "bond" ? null : "0.124",
    faceValue: { amount: "1000.01", currency: "ZMW" }, purchasePrice: { amount: "970.00", currency: "ZMW" },
    ...(kind === "bond" ? { couponFrequency: 2 } : { discountAmount: { amount: "30.01", currency: "ZMW" } }),
  }, 201));
  const calls: { path: string; method: string; init?: RequestInit }[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input), "http://localhost").pathname;
    const method = init?.method ?? "GET";
    calls.push({ path, method, init });
    if (path === "/api/accounts" && method === "GET") return accountRead();
    if (path === "/api/csrf-token" && method === "GET") return tokenRead();
    if (path === config.path && method === "GET") return securitiesRead();
    if (path === config.path && method === "POST") return onPost(JSON.parse(init?.body as string));
    throw new Error(`Unexpected ${method} ${path}`);
  }));

  function ControlledEntry() {
    const [open, setOpen] = useState(true);
    const changeOpen = (next: boolean) => { onOpenChange(next); setOpen(next); };
    const List = kind === "bond" ? BondList : BillList;
    return <>
      <config.Modal open={open} onOpenChange={changeOpen} onSuccess={success}>
        <button type="button">Record fixture security</button>
      </config.Modal>
      {initialSecuritiesRead && <List />}
    </>;
  }

  const user = userEvent.setup();
  render(<QueryClientProvider client={client}><ControlledEntry /></QueryClientProvider>);
  const fill = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  fill(config.name, draftName);
  fill(config.price, "970");
  fill("Face Value (ZMW)", "1000.01");
  fill("Purchase Date", "2026-03-12");
  if (kind === "bond") {
    fill("Maturity Date", "2031-03-12");
    fill("First coupon date you are entitled to", "2026-09-12");
    fill("Coupon Rate (%)", "18.99");
  }
  const select = () => screen.getByRole("combobox", { name: config.select });
  const button = () => screen.getByRole("button", { name: config.button });
  const openPicker = async () => {
    await waitFor(() => expect(select()).toBeEnabled());
    await user.click(select());
  };
  const choose = async (name = "Fixture cash (ZMW)") => {
    await openPicker();
    await user.click(await screen.findByRole("option", { name }));
  };
  const refresh = () => act(async () => { await client.invalidateQueries({ queryKey: key, exact: true }); });
  const submitForm = async () => {
    const form = screen.getByLabelText(config.name).closest("form");
    if (!form) throw new Error("Missing entry form");
    await act(async () => { fireEvent.submit(form); });
  };
  function expectNoSuccess() {
    expect(success).not.toHaveBeenCalled();
    expect(entryToast).not.toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringMatching(/Record Added/i) }));
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(screen.getByLabelText(config.name)).toHaveValue(draftName);
    expect(screen.getByLabelText(config.price)).toHaveValue(970);
  }
  async function expectSaved(expectedAccountId?: string, refusedPosts = 0) {
    await user.click(button());
    await waitFor(() => expect(success).toHaveBeenCalledTimes(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const posts = calls.filter(({ method }) => method === "POST"), last = posts.at(-1);
    expect(posts).toHaveLength(1 + refusedPosts);
    expect(last).toMatchObject({ path: config.path, init: { credentials: "include" } });
    const headers = new Headers(last?.init?.headers);
    expect(headers.get("x-capital-subject")).toBe(subject);
    expect(headers.get("x-capital-household")).toBe(household);
    expect(headers.get("x-csrf-token")).toBeTruthy();
    const [body] = onPost.mock.lastCall ?? [];
    expect(body).toMatchObject({ [config.nameKey]: draftName, status: "active",
      faceValue: "1000.01", purchasePrice: "970", purchaseDate: "2026-03-12",
      ...(kind === "bond" ? { maturityDate: "2031-03-12", couponRate: "0.1899" } : { maturityDate: "2026-06-11" }),
    });
    if (expectedAccountId) expect(body?.accountId).toBe(expectedAccountId);
    else expect(body).not.toHaveProperty("accountId");
  }
  return { accountRead, tokenRead, onPost, client, user, select, button, openPicker, choose, refresh,
    submitForm, expectNoSuccess, expectSaved, calls, fill, config, success, onOpenChange, securitiesRead,
    retireContext: () => retireOperationLifetime(operation) };
}

let previousOnline: boolean;
beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  entryToast.mockClear();
});
afterEach(() => {
  cleanup();
  if (identity.current) {
    retireOperationLifetime(identity.current.lifetime.operation);
    identity.current.lifetime.client.clear();
  }
  identity.current = null;
  clearCsrfToken();
  onlineManager.setOnline(previousOnline);
  vi.unstubAllGlobals();
});
