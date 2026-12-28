import { webcrypto } from "node:crypto";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { AddTransactionModal } from "../AddTransactionModal";
import type { TransactionFormValues } from "../form/schema";

const fixture = vi.hoisted(() => ({
  actor: "11111111-1111-4111-8111-111111111111",
  household: "22222222-2222-4222-8222-222222222222",
  accountId: "33333333-3333-4333-8333-333333333333",
}));

// Keep the modal, recurring controls, resolver, and both create mutations real.
vi.mock("@/hooks/useAccounts", async (original) => ({
  ...await original<typeof import("@/hooks/useAccounts")>(),
  useAccounts: () => ({ data: [{ id: fixture.accountId, name: "Shared cash", currency: "ZMW" }] }),
}));
vi.mock("@/hooks/useCategories", () => ({ useCategories: () => ({}) }));
vi.mock("@/hooks/useGoals", () => ({
  useGoals: () => ({}), useTransactionGoalLinks: () => ({}),
  useLinkTransaction: () => ({}), useUnlinkTransactionFromGoal: () => ({}),
}));
vi.mock("@/hooks/use-settings", () => ({
  useCreateMerchant: () => ({}), useUpdateMerchant: () => ({}),
  useUserPreferences: () => ({}), useProfile: () => ({ data: { id: fixture.actor } }),
}));
vi.mock("@/hooks", () => ({
  useTransactionTags: () => ({}), useSetTransactionTags: () => ({}), useAddTagsToTransaction: () => ({}),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/hooks/useTransactionReceipt", () => ({ useTransactionReceipt: () => ({ scanModalOpen: false }) }));
vi.mock("@/hooks/useTransactionAttachments", () => ({
  useTransactionAttachments: () => ({ attachments: [], clearAttachments: vi.fn() }),
}));
vi.mock("@/contexts/SettingsContext", () => ({ useSettings: () => ({ currency: "ZMW" }) }));
vi.mock("@/components/receipts/ReceiptScanModal", () => ({ ReceiptScanModal: () => null }));
vi.mock("@/components/transactions/AttachmentsSection", () => ({ AttachmentsSection: () => null }));
vi.mock("../form/TransactionFormFields", () => ({ TransactionFormFields: () => null }));
vi.mock("../form/GoalLinkingSection", () => ({ GoalLinkingSection: () => null }));
vi.mock("../form/NewTransactionAttachments", () => ({ NewTransactionAttachments: () => null }));
vi.mock("../form/TagsSection", () => ({ TagsSection: () => null }));
vi.mock("sonner", () => ({ toast: { error: vi.fn(), success: vi.fn() } }));

const recurringUrl = "/api/recurring/transaction";
const ordinaryUrl = "/api/transactions";
const daysError = "Enter a whole number from 0 to 30.";
const base: Partial<TransactionFormValues> = {
  accountId: fixture.accountId,
  amount: "12.35",
  merchantName: "Synthetic gym membership",
  date: new Date(2026, 10, 10),
};
const transaction = { id: "44444444-4444-4444-8444-444444444444", name: "Synthetic gym membership" };
const post = vi.fn((url: string, _init: RequestInit) => Response.json({
  success: true,
  data: url === recurringUrl ? { transaction, recurringRule: { id: "rule" } } : transaction,
}, { status: 201 }));
const reminder = () => screen.getByRole("textbox", { name: "Reminder Days" });
const submit = () => userEvent.click(screen.getByRole("button", { name: "Add Transaction" }));
const toggleRecurring = () => userEvent.click(screen.getByRole("checkbox", { name: "Recurring Transaction" }));

describe("Add Transaction reminder days", () => {
  let client: QueryClient;

  beforeEach(() => {
    post.mockClear();
    clearCsrfToken();
    const stored = new Map<string, string>();
    vi.stubGlobal("sessionStorage", {
      getItem: (key: string) => stored.get(key) ?? null,
      setItem: (key: string, value: string) => { stored.set(key, value); },
      removeItem: (key: string) => { stored.delete(key); },
    });
    vi.stubGlobal("crypto", webcrypto);
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/csrf-token") return Response.json({ csrfToken: "fixture-csrf" });
      if (init?.method === "POST" && (url === recurringUrl || url === ordinaryUrl)) return post(url, init);
      throw new Error("Unexpected fixture request");
    });
    activateOperationLifetime(createOperationLifetime({ subject: fixture.actor, household: fixture.household }));
    client = new QueryClient({ defaultOptions: { mutations: { retry: false }, queries: { retry: false } } });
  });

  afterEach(() => {
    cleanup();
    client.clear();
    retireOperationLifetime();
    clearCsrfToken();
    vi.unstubAllGlobals();
  });

  function mount(initialValues: Partial<TransactionFormValues> = {}) {
    const onSuccess = vi.fn();
    render(
      <QueryClientProvider client={client}>
        <AddTransactionModal open initialValues={{ ...base, ...initialValues }} onSuccess={onSuccess} />
      </QueryClientProvider>,
    );
    return onSuccess;
  }

  function expectRecurringRequest() {
    expect(post).toHaveBeenCalledTimes(1);
    const [url, init] = post.mock.calls[0];
    expect(url).toBe(recurringUrl);
    return JSON.parse(String(init.body)).recurring;
  }

  it.each(["", "1.5", "-1", "31", "1e1"])("shows an error for %j and posts only after correction", async (value) => {
    const onSuccess = mount();
    await toggleRecurring();
    expect(reminder()).toHaveValue("3");
    fireEvent.change(reminder(), { target: { value } });
    await submit();

    expect(await screen.findByRole("alert")).toHaveTextContent(daysError);
    expect(reminder()).toHaveValue(value);
    expect(reminder()).toHaveAttribute("aria-invalid", "true");
    expect(reminder()).toHaveAccessibleDescription(/Enter a whole number from 0 to 30/);
    expect(post).not.toHaveBeenCalled();

    fireEvent.change(reminder(), { target: { value: "0" } });
    await waitFor(() => expect(reminder()).toHaveAttribute("aria-invalid", "false"));
    await submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(expectRecurringRequest()).toMatchObject({ frequency: "monthly", reminderDays: 0 });
  });

  it("starts at 3 and accepts 30 when opened with recurring already selected", async () => {
    const onSuccess = mount({ isRecurring: true, recurringFrequency: "monthly" });
    expect(await screen.findByRole("textbox", { name: "Reminder Days" })).toHaveValue("3");
    fireEvent.change(reminder(), { target: { value: "30" } });
    await submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(expectRecurringRequest()).toMatchObject({ frequency: "monthly", reminderDays: 30 });
  });

  it.each([undefined, 0, 3])("preserves an untouched reminder value of %s at the request boundary", async (days) => {
    const onSuccess = mount({ isRecurring: true, recurringFrequency: "monthly", recurringReminderDays: days });
    await waitFor(() => expect(reminder()).toHaveValue(days === undefined ? "" : String(days)));
    await submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    const recurring = expectRecurringRequest();
    if (days === undefined) expect(recurring).not.toHaveProperty("reminderDays");
    else expect(recurring.reminderDays).toBe(days);
  });

  it("still submits an ordinary transaction after recurring is turned off with invalid days", async () => {
    const onSuccess = mount();
    await toggleRecurring();
    fireEvent.change(reminder(), { target: { value: "" } });
    await submit();
    expect(await screen.findByRole("alert")).toHaveTextContent(daysError);
    expect(post).not.toHaveBeenCalled();

    await toggleRecurring();
    expect(screen.queryByRole("textbox", { name: "Reminder Days" })).not.toBeInTheDocument();
    await submit();
    await waitFor(() => expect(onSuccess).toHaveBeenCalledOnce());
    expect(post).toHaveBeenCalledTimes(1);
    const [url, init] = post.mock.calls[0];
    expect(url).toBe(ordinaryUrl);
    expect(JSON.parse(String(init.body))).not.toHaveProperty("recurring");
  });
});
