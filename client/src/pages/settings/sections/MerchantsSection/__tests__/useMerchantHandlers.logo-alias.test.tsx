import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Merchant } from "@/hooks/use-settings";
import { useMerchantsSectionState } from "../hooks/useMerchantsSectionState";

const { apiCall } = vi.hoisted(() => ({ apiCall: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), apiCall }));
vi.mock("@/hooks/use-finance-data", () => ({ useCategories: () => ({ categories: [] }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const merchant = (id: string, logoUrl: string | null): Merchant => ({
  id, householdId: "h1", name: `Merchant ${id}`, logoUrl, category: null, defaultCategoryId: null, notes: null, isActive: true,
} as Merchant);
const OLD = "https://example.test/old.png", NEW = "/uploads/merchant-logos/new.png";
const logo = new File(["x"], "logo.png", { type: "image/png" });

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  return renderHook(() => useMerchantsSectionState(), { wrapper }).result;
}
const savedLogo = () => {
  const save = apiCall.mock.calls.find(([, init]) => init?.method === "PUT");
  return save && (JSON.parse(save[1].body) as { logoUrl?: string | null }).logoUrl;
};

beforeEach(() => { apiCall.mockReset(); });

it("saving the form after an upload keeps the uploaded logo", async () => {
  apiCall.mockImplementation(async (path: string) => (path.endsWith("/logo")
    ? { data: { merchant: merchant("a", NEW), logoUrl: NEW } } : { data: { merchant: merchant("a", NEW) } }));
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", OLD)));
  act(() => result.current.actions.setLogoFile(logo));
  await act(async () => { result.current.actions.handleUploadLogo(); });
  expect(result.current.state.merchantForm.logoUrl).toBe(NEW);
  await act(async () => { await result.current.actions.handleSaveMerchant(); });
  expect([undefined, NEW]).toContain(savedLogo());
});

it("saving the form after removing the logo does not bring it back", async () => {
  apiCall.mockResolvedValue({ data: { merchant: merchant("a", null) } });
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", OLD)));
  await act(async () => { result.current.actions.handleRemoveLogo(); });
  expect(result.current.state.merchantForm.logoUrl).toBe("");
  await act(async () => { await result.current.actions.handleSaveMerchant(); });
  expect([undefined, null]).toContain(savedLogo());
});

it("an upload that finishes after another merchant was opened leaves that merchant's form alone", async () => {
  let finish: (value: unknown) => void = () => {};
  apiCall.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", OLD)));
  act(() => result.current.actions.setLogoFile(logo));
  await act(async () => { result.current.actions.handleUploadLogo(); });
  act(() => result.current.actions.openEdit(merchant("b", null)));
  await act(async () => { finish({ data: { merchant: merchant("a", NEW), logoUrl: NEW } }); });
  expect(result.current.state.merchantForm.logoUrl).toBe("");
});

it("a refused alias or logo stays in the form to correct", async () => {
  apiCall.mockRejectedValue(new Error("refused"));
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", null)));
  act(() => { result.current.actions.setAliasInput("Taken name"); result.current.actions.setLogoFile(logo); });
  await act(async () => { result.current.actions.handleAddAlias(); result.current.actions.handleUploadLogo(); });
  expect(result.current.state.aliasInput).toBe("Taken name");
  expect(result.current.state.logoFile).toBe(logo);
});
