import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import PreferencesSection from "..";
import { personalEnvelope, personalPreferences, personalUserId } from "@/hooks/__tests__/personal-preferences-fixture";

const mocks = vi.hoisted(() => ({ fetch: vi.fn(), api: vi.fn() }));
vi.mock("@/lib/protected-fetch", () => ({ protectedFetch: mocks.fetch }));
vi.mock("@/lib/api", () => ({ apiCall: mocks.api, securityApi: {} }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
let client: QueryClient;
let wasOnline: boolean;
function mount(cached = true) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  client.setQueryData(["profile"], { id: personalUserId });
  client.setQueryData(["householdMembers"], [{ userId: personalUserId, name: "Synthetic member", role: "member", joinedAt: null }]);
  client.setQueryData(["aiConsent"], {
    consentGiven: false, consentDate: null, consentVersion: null, currentVersion: "v2.0", needsReconsent: false,
  });
  if (cached) client.setQueryData(["userPreferences"], personalPreferences());
  return render(<QueryClientProvider client={client}><PreferencesSection /></QueryClientProvider>);
}
beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  mocks.fetch.mockReset(); mocks.api.mockReset();
});
afterEach(() => { cleanup(); client?.clear(); onlineManager.setOnline(wasOnline); });

it("does not display fallback controls or write defaults after a failed GET and permits retry", async () => {
  mocks.fetch.mockRejectedValueOnce(new Error("Preferences offline")).mockResolvedValueOnce(new Response(JSON.stringify(personalEnvelope())));
  mount(false);
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Personal preferences could not be loaded. Try again in a moment.");
  expect(alert).not.toHaveTextContent("Preferences offline");
  expect(screen.queryByRole("switch", { name: "Remember last used account" })).not.toBeInTheDocument();
  expect(mocks.api).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Retry Loading Preferences" }));
  expect(await screen.findByRole("switch", { name: "Remember last used account" })).toBeChecked();
});

it("shows a paused initial read and waits for real preferences after reconnect", async () => {
  onlineManager.setOnline(false);
  const read = Promise.withResolvers<Response>();
  mocks.fetch.mockReturnValueOnce(read.promise);
  mount(false);

  expect(await screen.findByText("Reconnect to load your personal preferences.")).toBeVisible();
  expect(client.getQueryState(["userPreferences"])?.fetchStatus).toBe("paused");
  expect(screen.getByRole("button", { name: "Retry Loading Preferences" })).toBeDisabled();
  expect(screen.queryByRole("switch", { name: "Remember last used account" })).not.toBeInTheDocument();
  expect(mocks.fetch).not.toHaveBeenCalled();

  act(() => onlineManager.setOnline(true));
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
  expect(screen.queryByRole("switch", { name: "Remember last used account" })).not.toBeInTheDocument();
  await act(async () => read.resolve(Response.json(personalEnvelope({ rememberLastAccount: false }))));
  expect(await screen.findByRole("switch", { name: "Remember last used account" })).not.toBeChecked();
  expect(mocks.api).not.toHaveBeenCalled();
});

it("keeps offline OCR edits as a draft and saves only on a new online click", async () => {
  mocks.api.mockResolvedValueOnce(personalEnvelope({ autoCreateFromReceipt: true, requireOcrReview: false }));
  mount();
  const automation = screen.getByRole("switch", { name: "Automatically match or create transactions" });
  const manual = screen.getByRole("switch", { name: "Require manual review" });
  const save = screen.getByRole("button", { name: "Save Preferences" });

  fireEvent.click(automation);
  act(() => {
    onlineManager.setOnline(false);
    fireEvent.click(save);
  });
  fireEvent.click(manual);
  expect(screen.getByText("You’re offline. Reconnect to save your changes.")).toBeVisible();
  expect(save).toBeDisabled();
  expect(automation).toBeChecked();
  expect(manual).not.toBeChecked();
  expect(client.getMutationCache().getAll()).toHaveLength(0);
  expect(client.getQueryData(["userPreferences"])).toEqual(personalPreferences());

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(save).toBeEnabled());
  expect(mocks.api).not.toHaveBeenCalled();
  fireEvent.click(save);
  await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());
  expect(JSON.parse(mocks.api.mock.calls[0][1].body)).toEqual({ autoCreateFromReceipt: true, requireOcrReview: false });
  await waitFor(() => expect(screen.getByRole("button", { name: "Save Preferences" })).toBeDisabled());
});

it.each([
  ["rememberLastAccount", "Remember last used account", false],
  ["rememberLastCategoryPerMerchant", "Remember category per merchant", false],
  ["autoFillTodayDate", "Auto-fill today's date", false],
  ["skipDuplicateImports", "Skip duplicate transactions", false],
  ["autoAssignCategoriesFromRules", "Auto-assign categories from rules", false],
  ["autoCreateFromReceipt", "Automatically match or create transactions", true],
  ["requireOcrReview", "Require manual review", false],
] as const)("saves only the edited offered %s field after acknowledgement", async (field, label, value) => {
  mocks.api.mockResolvedValueOnce(personalEnvelope({ [field]: value })); mount();
  fireEvent.click(screen.getByRole("switch", { name: label }));
  fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1));
  expect(JSON.parse(mocks.api.mock.calls[0][1].body)).toEqual({ [field]: value });
  await waitFor(() => expect(screen.getByRole("button", { name: "Save Preferences" })).toBeDisabled());
});

it("saves the selected transaction type through the actual select", async () => {
  mocks.api.mockResolvedValueOnce(personalEnvelope({ defaultTransactionType: "income" })); mount();
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Default Transaction Type" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("option", { name: "Income" }));
  fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1));
  expect(JSON.parse(mocks.api.mock.calls[0][1].body)).toEqual({ defaultTransactionType: "income" });
});

it.each([["Home", 0], ["End", 100]] as const)("preserves the full OCR percentage boundary %s=%s", async (key, value) => {
  mocks.api.mockResolvedValueOnce(personalEnvelope({ ocrConfidenceThreshold: value })); mount();
  fireEvent.keyDown(screen.getByRole("slider"), { key });
  fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(1));
  expect(JSON.parse(mocks.api.mock.calls[0][1].body)).toEqual({ ocrConfidenceThreshold: value });
  await waitFor(() => expect(screen.getByText(`${value}%`)).toBeInTheDocument());
});

it("keeps refused and newer drafts across delayed acknowledgement and refetch without showing backend text", async () => {
  let resolve!: (value: unknown) => void;
  const refusal = Object.assign(new Error("Internal validation details"), { status: 422, code: "VALIDATION_ERROR" });
  mocks.api.mockRejectedValueOnce(refusal).mockReturnValueOnce(new Promise(yes => { resolve = yes; })).mockResolvedValueOnce(personalEnvelope());
  mount();
  fireEvent.click(screen.getByRole("switch", { name: "Remember last used account" }));
  fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent("Some of the details aren't valid. Check them and try again.");
  expect(alert).not.toHaveTextContent("Internal validation details");
  expect(screen.getByRole("switch", { name: "Remember last used account" })).not.toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Retry Save" }));
  fireEvent.click(screen.getByRole("switch", { name: "Remember last used account" }));
  act(() => client.setQueryData(["userPreferences"], personalPreferences()));
  await act(async () => { resolve(personalEnvelope({ rememberLastAccount: false })); });
  expect(screen.getByRole("switch", { name: "Remember last used account" })).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(3));
  expect(JSON.parse(mocks.api.mock.calls[2][1].body)).toEqual({ rememberLastAccount: true });
});

it.each([false, true])("keeps an unconfirmed save as a draft before a deliberate retry (readback fails: %s)", async fails => {
  const put = Promise.withResolvers<unknown>();
  const readback = Promise.withResolvers<Response>();
  mocks.api.mockImplementationOnce((_url, _options, _stepUp, _csrfRetried, _operation,
    beforeSend?: (phase: "send" | "refused") => void) => {
    beforeSend?.("send");
    return put.promise;
  }).mockResolvedValueOnce(personalEnvelope({ autoCreateFromReceipt: true }));
  mocks.fetch.mockReturnValueOnce(readback.promise);
  if (fails) mocks.fetch.mockResolvedValueOnce(Response.json(personalEnvelope()));
  mount();
  const automation = screen.getByRole("switch", { name: "Automatically match or create transactions" });
  fireEvent.click(automation);
  fireEvent.click(screen.getByRole("button", { name: "Save Preferences" }));
  await waitFor(() => expect(mocks.api).toHaveBeenCalledOnce());

  await act(async () => {
    onlineManager.setOnline(false);
    put.reject(new TypeError("Internal transport details"));
  });
  const alert = await screen.findByRole("alert");
  expect(alert).toHaveTextContent(/could not confirm/i);
  expect(alert).not.toHaveTextContent("Internal transport details");
  expect(screen.queryByRole("switch", { name: "Automatically match or create transactions" })).not.toBeInTheDocument();
  expect(client.getQueryData(["userPreferences"])).toBeUndefined();
  expect(screen.getByRole("button", { name: "Retry Save" })).toBeDisabled();

  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce());
  expect(await screen.findByText("Checking saved preferences…")).toBeVisible();
  expect(screen.getByRole("button", { name: "Retry Save" })).toBeDisabled();
  expect(mocks.api).toHaveBeenCalledOnce();
  await act(async () => readback.resolve(fails
    ? Response.json({ error: { message: "Internal readback details" } }, { status: 503 })
    : Response.json(personalEnvelope())));
  if (fails) {
    await waitFor(() => expect(screen.getByRole("button", { name: "Retry Loading Preferences" })).toBeEnabled());
    expect(screen.queryByRole("switch", { name: "Automatically match or create transactions" })).not.toBeInTheDocument();
    expect(screen.queryByText(/Internal readback details/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry Save" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Retry Loading Preferences" }));
    await waitFor(() => expect(mocks.fetch).toHaveBeenCalledTimes(2));
  }
  await waitFor(() => expect(screen.getByRole("button", { name: "Retry Save" })).toBeEnabled());
  expect(screen.getByRole("switch", { name: "Automatically match or create transactions" })).toBeChecked();
  expect(mocks.api).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Retry Save" }));
  await waitFor(() => expect(mocks.api).toHaveBeenCalledTimes(2));
  expect(JSON.parse(mocks.api.mock.calls[1][1].body)).toEqual({ autoCreateFromReceipt: true });
  await waitFor(() => expect(screen.getByRole("button", { name: "Save Preferences" })).toBeDisabled());
  expect(mocks.fetch).toHaveBeenCalledTimes(fails ? 2 : 1);
  expect(mocks.api).toHaveBeenCalledTimes(2);
});
