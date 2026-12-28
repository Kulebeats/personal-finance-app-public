/**
 * HouseholdSection - structural "no household yet" detection (FIX P7b-3)
 *
 * Same bug as the Dashboard onboarding gate lived here too: isNotFound used
 * to substring-match the server's error message ("No household found").
 * This proves the section now keys off the structural HOUSEHOLD_NOT_FOUND
 * code / 404 status instead, so a reworded server message still shows the
 * create-household form rather than a raw error string.
 */
import { act, cleanup, render, screen, waitFor, fireEvent } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  activateOperationLifetime,
  createOperationLifetime,
  retireOperationLifetime,
} from "@/lib/operation-lifetime";
import HouseholdSection from "../index";
import { readHouseholdGeneral } from "../household-general";
import type { HouseholdData } from "../types";

vi.mock("../components/CreateHouseholdForm", () => ({
  CreateHouseholdForm: () => <div>create-household-form</div>,
}));

vi.mock("../components/EditHouseholdForm", () => ({
  EditHouseholdForm: ({ data }: { data: HouseholdData }) => (
    <div>
      <span>edit-household-form</span>
      <input aria-label="Household draft" defaultValue={data.household.name} />
      <span>{data.household.name}</span>
      <span>{data.household.currency}</span>
    </div>
  ),
}));

vi.mock("../components/BudgetRolloverSetting", () => ({
  BudgetRolloverSetting: () => <div>budget-rollover-setting</div>,
}));

vi.mock("../components/ExchangeRates", () => ({
  ExchangeRates: ({ householdCurrency }: { householdCurrency: string }) => (
    <div role="region" aria-label={`Exchange rates in ${householdCurrency}`}>
      exchange-rates
      <input aria-label="Exchange draft amount" />
    </div>
  ),
}));

const generalPath = "/api/household/general";
const generalFilter = { queryKey: ["householdGeneral"], exact: true } as const;
const household = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Fern Household",
  currency: "ZMW",
  fiscalYearStartMonth: null,
};
const otherId = "22222222-2222-4222-8222-222222222222";
const subjectId = "33333333-3333-4333-8333-333333333333";
const loaded = { household, preferences: null };
const getResponse = (data: unknown = loaded) => Response.json({ success: true, data });
const errorResponse = (status: number, error: { code?: string; message: string }) =>
  Response.json({ success: false, error }, { status });
const mockFetch = vi.fn();
let previousOnline: boolean;
let queryClient: QueryClient;

function renderWithClient() {
  return render(
    <QueryClientProvider client={queryClient}>
      <HouseholdSection />
    </QueryClientProvider>,
  );
}

function expectNoHouseholdControls() {
  for (const text of ["create-household-form", "edit-household-form", "budget-rollover-setting", "exchange-rates"]) {
    expect(screen.queryByText(text)).not.toBeInTheDocument();
  }
}

beforeEach(() => {
  previousOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  vi.stubGlobal("fetch", mockFetch);
  mockFetch.mockReset();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  retireOperationLifetime();
  onlineManager.setOnline(previousOnline);
  focusManager.setFocused(undefined);
  vi.unstubAllGlobals();
});

describe("Household general response", () => {
  it("accepts a GET with nullable fiscal month and a PUT without preferences", () => {
    expect(readHouseholdGeneral({ success: true, data: loaded }, household.id)).toEqual(loaded);
    const saved = { household: { ...household, name: "New name", currency: "CAD" } };
    expect(readHouseholdGeneral({ success: true, data: saved }, household.id)).toEqual(saved);
  });

  it.each([
    { success: false, data: loaded },
    { success: true, data: { household: { ...household, currency: undefined } } },
    { success: true, data: { household: { ...household, currency: "12!" } } },
    { success: true, data: { household: { ...household, fiscalYearStartMonth: 1.5 } } },
    { success: true, data: { household: { ...household, id: otherId } } },
  ])("rejects an invalid or contradictory household envelope %#", response => {
    expect(() => readHouseholdGeneral(response, household.id)).toThrow();
  });
});

describe("HouseholdSection", () => {
  it("shows the create-household form when the server returns the structural HOUSEHOLD_NOT_FOUND code", async () => {
    mockFetch.mockResolvedValue(
      errorResponse(404, { code: "HOUSEHOLD_NOT_FOUND", message: "No household found" }),
    );

    renderWithClient();

    expect(await screen.findByText("create-household-form")).toBeInTheDocument();
  });

  // The whole point of the fix: a reworded message must not break detection.
  it("still shows the create-household form when the message is reworded, keyed off the structural code", async () => {
    mockFetch.mockResolvedValue(
      errorResponse(404, { code: "HOUSEHOLD_NOT_FOUND", message: "This account has not created a household yet." }),
    );

    renderWithClient();

    expect(await screen.findByText("create-household-form")).toBeInTheDocument();
  });

  it("accepts a legacy household endpoint error envelope with no code for an unbound household", async () => {
    mockFetch.mockResolvedValue(errorResponse(404, { message: "No household found" }));
    renderWithClient();
    expect(await screen.findByText("create-household-form")).toBeInTheDocument();
  });

  it.each([
    { name: "server error", reply: () => errorResponse(503, { code: "INTERNAL_ERROR", message: "internal detail" }) },
    { name: "unrelated 404 code", reply: () => errorResponse(404, { code: "NOT_FOUND", message: "internal detail" }) },
    { name: "non-API 404", reply: () => new Response("internal detail", { status: 404 }) },
  ])("shows safe retry instead of onboarding after a $name", async ({ reply }) => {
    mockFetch.mockResolvedValueOnce(reply()).mockResolvedValueOnce(getResponse());
    renderWithClient();
    expect(await screen.findByRole("alert")).toHaveTextContent("Household settings could not be loaded.");
    expect(screen.queryByText("internal detail")).not.toBeInTheDocument();
    expectNoHouseholdControls();
    fireEvent.click(screen.getByRole("button", { name: "Retry loading household settings" }));
    expect(await screen.findByText("edit-household-form")).toBeInTheDocument();
    expect(mockFetch.mock.calls.map(([url, init]) => [url, init.method ?? "GET"])).toEqual([
      [generalPath, "GET"],
      [generalPath, "GET"],
    ]);
  });

  it("waits for a paused first read, then loads the real household on reconnect", async () => {
    onlineManager.setOnline(false);
    mockFetch.mockResolvedValueOnce(getResponse());
    renderWithClient();
    expect(await screen.findByRole("status")).toHaveTextContent("Connect to the internet to load household settings.");
    expectNoHouseholdControls();
    expect(mockFetch).not.toHaveBeenCalled();

    await act(async () => { onlineManager.setOnline(true); });
    expect(await screen.findByText("Fern Household")).toBeInTheDocument();
    expect(screen.getByText("budget-rollover-setting")).toBeInTheDocument();
    expect(screen.getByText("exchange-rates")).toBeInTheDocument();
    expect(queryClient.getQueryData(generalFilter.queryKey)).toEqual(loaded);
    expect(mockFetch).toHaveBeenCalledExactlyOnceWith(generalPath, expect.objectContaining({ credentials: "include" }));
  });

  it.each([
    { name: "a wrong household", response: { household: { ...household, id: otherId } } },
    { name: "a missing currency", response: { household: { ...household, currency: undefined } } },
  ])("withholds the signed editor for $name until a valid GET succeeds", async ({ response }) => {
    activateOperationLifetime(createOperationLifetime({ subject: subjectId, household: household.id }));
    mockFetch.mockResolvedValueOnce(getResponse(response)).mockResolvedValueOnce(getResponse());
    renderWithClient();

    expect(await screen.findByRole("alert")).toHaveTextContent("Household settings could not be loaded.");
    expectNoHouseholdControls();
    expect(queryClient.getQueryData(generalFilter.queryKey)).toBeUndefined();
    expect(mockFetch).toHaveBeenCalledWith(generalPath, expect.objectContaining({
      headers: expect.objectContaining({ "X-Capital-Subject": subjectId, "X-Capital-Household": household.id }),
    }));
    fireEvent.click(screen.getByRole("button", { name: "Retry loading household settings" }));
    expect(await screen.findByText("Fern Household")).toBeInTheDocument();
    expect(queryClient.getQueryData(generalFilter.queryKey)).toEqual(loaded);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it("does not offer onboarding for a legacy 404 when the session already has a household", async () => {
    activateOperationLifetime(createOperationLifetime({ subject: subjectId, household: household.id }));
    mockFetch.mockResolvedValueOnce(errorResponse(404, { message: "No household found" }));
    renderWithClient();
    expect(await screen.findByRole("alert")).toHaveTextContent("Household settings could not be loaded.");
    expectNoHouseholdControls();
  });

  it("preserves household and exchange drafts during a same-currency focus refresh and withholds them after refusal", async () => {
    const refresh = Promise.withResolvers<Response>();
    const retry = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(getResponse()).mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(errorResponse(403, { code: "FORBIDDEN", message: "internal detail" }))
      .mockReturnValueOnce(retry.promise);
    queryClient.setQueryDefaults(generalFilter.queryKey, { staleTime: 0, refetchOnWindowFocus: true });
    renderWithClient();
    const draft = await screen.findByRole("textbox", { name: "Household draft" });
    const amount = screen.getByRole("textbox", { name: "Exchange draft amount" });
    fireEvent.change(draft, { target: { value: "Unsaved local name" } });
    fireEvent.change(amount, { target: { value: "12.50" } });
    act(() => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("textbox", { name: "Household draft" })).toBe(draft);
    expect(screen.getByRole("textbox", { name: "Exchange draft amount" })).toBe(amount);

    const refreshed = { ...loaded, household: { ...household, name: "Other saved name" } };
    await act(async () => { refresh.resolve(getResponse(refreshed)); });
    expect(await screen.findByText("Other saved name")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Household draft" })).toBe(draft);
    expect(draft).toHaveValue("Unsaved local name");
    expect(screen.getByRole("textbox", { name: "Exchange draft amount" })).toBe(amount);
    expect(amount).toHaveValue("12.50");
    await act(async () => { await queryClient.refetchQueries(generalFilter); });
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(queryClient.getQueryData(generalFilter.queryKey)).toEqual(refreshed);
    expectNoHouseholdControls();

    const retryButton = screen.getByRole("button", { name: "Retry loading household settings" });
    fireEvent.click(retryButton);
    await waitFor(() => expect(retryButton).toBeDisabled());
    expectNoHouseholdControls();
    await act(async () => { retry.resolve(getResponse(refreshed)); });
    expect(await screen.findByText("edit-household-form")).toBeInTheDocument();
    expect(mockFetch).toHaveBeenCalledTimes(4);
  });

  it.each(["a transient failure", "a paused refresh"])("keeps the draft and hides stale controls during %s", async reason => {
    const resumed = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(getResponse());
    if (reason === "a transient failure") {
      mockFetch.mockResolvedValueOnce(errorResponse(503, { code: "UNAVAILABLE", message: "internal detail" }));
    }
    mockFetch.mockReturnValueOnce(resumed.promise);
    renderWithClient();
    const draft = await screen.findByRole("textbox", { name: "Household draft" });
    fireEvent.change(draft, { target: { value: "Keep this draft" } });

    if (reason === "a paused refresh") {
      await act(async () => { onlineManager.setOnline(false); });
      act(() => { void queryClient.refetchQueries(generalFilter); });
      const status = await screen.findByRole("status");
      expect(status).toHaveTextContent("Connect to the internet to load household settings.");
      expect(mockFetch).toHaveBeenCalledTimes(1);
    } else {
      await act(async () => { await queryClient.refetchQueries(generalFilter); });
      expect(await screen.findByRole("alert")).toHaveTextContent("Household settings could not be loaded.");
      expect(mockFetch).toHaveBeenCalledTimes(2);
    }
    expect(draft).toBeInTheDocument();
    expect(draft).not.toBeVisible();
    expect(screen.queryByText("budget-rollover-setting")).not.toBeInTheDocument();
    expect(screen.queryByText("exchange-rates")).not.toBeInTheDocument();
    if (reason === "a paused refresh") {
      await act(async () => { onlineManager.setOnline(true); });
    } else {
      fireEvent.click(screen.getByRole("button", { name: "Retry loading household settings" }));
    }
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(reason === "a paused refresh" ? 2 : 3));
    expect(draft).not.toBeVisible();
    await act(async () => { resumed.resolve(getResponse()); });
    expect(await screen.findByRole("textbox", { name: "Household draft" })).toBe(draft);
    expect(draft).toHaveValue("Keep this draft");
    expect(screen.getByText("exchange-rates")).toBeInTheDocument();
  });

  it("withholds controls after a pause and reconnect in one batch until the resumed GET succeeds", async () => {
    const resumed = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(getResponse()).mockReturnValueOnce(resumed.promise);
    renderWithClient();
    const draft = await screen.findByRole("textbox", { name: "Household draft" });
    fireEvent.change(draft, { target: { value: "Keep this draft" } });

    await act(async () => {
      onlineManager.setOnline(false);
      void queryClient.refetchQueries(generalFilter);
      expect(queryClient.getQueryState(generalFilter.queryKey)?.fetchStatus).toBe("paused");
      onlineManager.setOnline(true);
    });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(draft).toBeInTheDocument();
    expect(draft).not.toBeVisible();
    expect(screen.queryByText("budget-rollover-setting")).not.toBeInTheDocument();
    expect(screen.queryByText("exchange-rates")).not.toBeInTheDocument();
    await act(async () => { resumed.resolve(getResponse()); });
    expect(await screen.findByRole("textbox", { name: "Household draft" })).toBe(draft);
    expect(draft).toHaveValue("Keep this draft");
    expect(screen.getByRole("region", { name: "Exchange rates in ZMW" })).toBeVisible();
  });

  it("withholds exchange rates through currency invalidation and shows only the currency returned by the next GET", async () => {
    const refreshed = Promise.withResolvers<Response>();
    mockFetch.mockResolvedValueOnce(getResponse()).mockReturnValueOnce(refreshed.promise);
    renderWithClient();
    const draft = await screen.findByRole("textbox", { name: "Household draft" });
    fireEvent.change(draft, { target: { value: "Keep this draft" } });
    expect(screen.getByRole("region", { name: "Exchange rates in ZMW" })).toBeVisible();

    await act(async () => { await queryClient.invalidateQueries({ ...generalFilter, refetchType: "none" }); });
    expect(screen.queryByText("exchange-rates")).not.toBeInTheDocument();
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(draft).toHaveValue("Keep this draft");
    act(() => { void queryClient.refetchQueries(generalFilter); });
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(2));
    expect(screen.queryByText("exchange-rates")).not.toBeInTheDocument();
    expect(draft).toBeInTheDocument();

    await act(async () => { refreshed.resolve(getResponse({ ...loaded, household: { ...household, currency: "USD" } })); });
    expect(await screen.findByRole("region", { name: "Exchange rates in USD" })).toBeVisible();
    expect(screen.queryByRole("region", { name: "Exchange rates in ZMW" })).not.toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Household draft" })).toBe(draft);
    expect(draft).toHaveValue("Keep this draft");
  });

  it("suppresses a response from a retired signed household", async () => {
    activateOperationLifetime(createOperationLifetime({ subject: subjectId, household: household.id }));
    const pending = Promise.withResolvers<Response>();
    mockFetch.mockReturnValueOnce(pending.promise);
    renderWithClient();
    await waitFor(() => expect(mockFetch).toHaveBeenCalledTimes(1));
    await act(async () => {
      activateOperationLifetime(createOperationLifetime({ subject: subjectId, household: otherId }));
      pending.resolve(getResponse());
    });
    expect(queryClient.getQueryData(generalFilter.queryKey)).toBeUndefined();
    expectNoHouseholdControls();
  });
});
