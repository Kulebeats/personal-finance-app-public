import { act, render, renderHook, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import type { Merchant } from "@/hooks/use-settings";
import { MerchantFormDialog } from "../components/MerchantFormDialog";
import { useMerchantsSectionState } from "../hooks/useMerchantsSectionState";

const { apiCall } = vi.hoisted(() => ({ apiCall: vi.fn() }));
vi.mock("@/lib/api", async (original) => ({ ...(await original<typeof import("@/lib/api")>()), apiCall }));
vi.mock("@/lib/protected-fetch", async (original) => ({
  ...(await original<typeof import("@/lib/protected-fetch")>()),
  protectedFetch: vi.fn(async () => ({ ok: true, json: async () => ({ data: { aliases: [] } }) })),
}));
vi.mock("@/hooks/use-finance-data", () => ({ useCategories: () => ({ categories: [] }) }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const merchant = (id: string, logoUrl: string | null): Merchant => ({
  id, householdId: "h1", name: `Merchant ${id}`, logoUrl, category: null, defaultCategoryId: null, notes: null, isActive: true,
} as Merchant);
const OLD = "https://example.test/old.png", NEW = "/uploads/merchant-logos/new.png";
const logo = new File(["x"], "logo.png", { type: "image/png" });

function pendingResponse() {
  let resolve!: (value: unknown) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise((accept, refuse) => { resolve = accept; reject = refuse; });
  return { promise, resolve, reject };
}

function queryWrapper() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  return ({ children }: { children: ReactNode }) => <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
}

function setup() {
  return renderHook(() => useMerchantsSectionState(), { wrapper: queryWrapper() }).result;
}
const savedLogo = () => {
  const save = apiCall.mock.calls.find(([, init]) => init?.method === "PUT");
  return save && (JSON.parse(save[1].body) as { logoUrl?: string | null }).logoUrl;
};

beforeEach(() => { apiCall.mockReset(); });

it("retries the selected logo and saves newer details against the merchant already created", async () => {
  const saved = merchant("created", null);
  const firstUpload = pendingResponse();
  apiCall.mockResolvedValueOnce({ data: { merchant: saved } })
    .mockReturnValueOnce(firstUpload.promise)
    .mockResolvedValueOnce({ data: { merchant: { ...saved, notes: "New notes" } } })
    .mockResolvedValueOnce({ data: { merchant: { ...saved, logoUrl: NEW }, logoUrl: NEW } });
  const result = setup();
  act(() => result.current.actions.openCreate());
  act(() => {
    result.current.actions.setMerchantForm((form) => ({ ...form, name: saved.name }));
    result.current.actions.setLogoFile(logo);
  });

  let firstSave!: Promise<void>;
  act(() => {
    firstSave = result.current.actions.handleSaveMerchant();
    void result.current.actions.handleSaveMerchant();
  });
  await waitFor(() => {
    expect(result.current.state.editingMerchant?.id).toBe(saved.id);
    expect(result.current.derived.isSaving).toBe(true);
    expect(apiCall).toHaveBeenCalledTimes(2);
  });
  act(() => result.current.actions.setMerchantForm((form) => ({ ...form, notes: "New notes" })));
  await act(async () => { await result.current.actions.handleSaveMerchant(); });
  expect(apiCall).toHaveBeenCalledTimes(2);

  await act(async () => { firstUpload.reject(new Error("upload refused")); await firstSave; });
  expect(result.current.state.isDialogOpen).toBe(true);
  expect(result.current.state.logoUploadFailed).toBe(true);
  expect(result.current.state.logoFile).toBe(logo);
  expect(result.current.state.merchantForm.notes).toBe("New notes");

  await act(async () => { await result.current.actions.handleSaveMerchant(); });
  expect(apiCall.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
    ["/merchants", "POST"],
    ["/merchants/created/logo", "POST"],
    ["/merchants/created", "PUT"],
    ["/merchants/created/logo", "POST"],
  ]);
  expect(apiCall.mock.calls[1][1].body.get("logo")).toBe(logo);
  expect(JSON.parse(apiCall.mock.calls[2][1].body)).toMatchObject({ notes: "New notes" });
  expect(apiCall.mock.calls[3][1].body.get("logo")).toBe(logo);
  expect(result.current.state.logoFile).toBeNull();
  expect(result.current.state.isDialogOpen).toBe(false);
});

it("clears the selected file and partial failure after Remove Logo, so Save keeps the logo removed", async () => {
  const saved = merchant("created", OLD);
  apiCall.mockResolvedValueOnce({ data: { merchant: saved } })
    .mockRejectedValueOnce(new Error("upload refused"))
    .mockResolvedValue({ data: { merchant: { ...saved, logoUrl: null } } });
  function DialogHarness() {
    const state = useMerchantsSectionState();
    return (
      <>
        <button type="button" onClick={state.actions.openCreate}>Add merchant</button>
        <MerchantFormDialog state={state} />
      </>
    );
  }
  const user = userEvent.setup();
  render(<DialogHarness />, { wrapper: queryWrapper() });
  await user.click(screen.getByRole("button", { name: "Add merchant" }));
  await user.type(screen.getByLabelText("Name"), saved.name);
  await user.type(screen.getByLabelText("Logo URL (optional)"), OLD);
  const fileInput = screen.getByLabelText("Upload Logo") as HTMLInputElement;
  await user.upload(fileInput, logo);
  const save = screen.getByRole("button", { name: "Save" });
  await user.click(save);
  expect(await screen.findByRole("status")).toHaveTextContent("Merchant details were saved. The logo upload failed.");
  expect(fileInput.files?.[0]).toBe(logo);

  const remove = screen.getByRole("button", { name: "Remove Logo" });
  await waitFor(() => expect(remove).toBeEnabled());
  await user.click(remove);
  await waitFor(() => expect(fileInput.files).toHaveLength(0));
  expect(screen.queryByRole("status")).not.toBeInTheDocument();
  expect(screen.getByLabelText("Logo URL (optional)")).toHaveValue("");

  await waitFor(() => expect(save).toBeEnabled());
  await user.click(save);
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(apiCall.mock.calls.map(([path, init]) => [path, init.method])).toEqual([
    ["/merchants", "POST"],
    ["/merchants/created/logo", "POST"],
    ["/merchants/created/logo", "DELETE"],
    ["/merchants/created", "PUT"],
  ]);
  expect(JSON.parse(apiCall.mock.calls[3][1].body)).not.toHaveProperty("logoUrl");
});

it("keeps an open draft's newer URL and replacement file when an earlier selected upload finishes", async () => {
  const saved = merchant("created", null);
  const firstUpload = pendingResponse();
  const replacement = new File(["y"], "replacement.png", { type: "image/png" });
  apiCall.mockResolvedValueOnce({ data: { merchant: saved } }).mockReturnValueOnce(firstUpload.promise);
  const result = setup();
  act(() => result.current.actions.openCreate());
  act(() => {
    result.current.actions.setMerchantForm((form) => ({ ...form, name: saved.name }));
    result.current.actions.setLogoFile(logo);
  });
  let saving!: Promise<void>;
  act(() => { saving = result.current.actions.handleSaveMerchant(); });
  await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(2));
  act(() => {
    result.current.actions.setMerchantForm((form) => ({ ...form, logoUrl: OLD }));
    result.current.actions.setLogoFile(replacement);
  });
  await act(async () => { firstUpload.resolve({ data: { merchant: saved, logoUrl: NEW } }); await saving; });
  expect(result.current.state.isDialogOpen).toBe(true);
  expect(result.current.state.editingMerchant?.logoUrl).toBe(NEW);
  expect(result.current.state.merchantForm.logoUrl).toBe(OLD);
  expect(result.current.state.logoFile).toBe(replacement);
});

it("keeps the replacement file clear of an earlier file's upload failure", async () => {
  const saved = merchant("created", null);
  const firstUpload = pendingResponse();
  const replacement = new File(["y"], "replacement.png", { type: "image/png" });
  apiCall.mockResolvedValueOnce({ data: { merchant: saved } })
    .mockReturnValueOnce(firstUpload.promise)
    .mockResolvedValueOnce({ data: { merchant: saved } })
    .mockResolvedValueOnce({ data: { merchant: { ...saved, logoUrl: NEW }, logoUrl: NEW } });
  const result = setup();
  act(() => result.current.actions.openCreate());
  act(() => {
    result.current.actions.setMerchantForm((form) => ({ ...form, name: saved.name }));
    result.current.actions.setLogoFile(logo);
  });
  let saving!: Promise<void>;
  act(() => { saving = result.current.actions.handleSaveMerchant(); });
  await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(2));
  act(() => result.current.actions.setLogoFile(replacement));
  await act(async () => { firstUpload.reject(new Error("upload refused")); await saving; });

  expect(result.current.state.isDialogOpen).toBe(true);
  expect(result.current.state.editingMerchant?.id).toBe(saved.id);
  expect(result.current.state.logoFile).toBe(replacement);
  expect(result.current.state.logoUploadFailed).toBe(false);

  await act(async () => { await result.current.actions.handleSaveMerchant(); });
  expect(apiCall.mock.calls.map(([path]) => path)).toEqual([
    "/merchants", "/merchants/created/logo", "/merchants/created", "/merchants/created/logo",
  ]);
  expect(apiCall.mock.calls[1][1].body.get("logo")).toBe(logo);
  expect(apiCall.mock.calls[3][1].body.get("logo")).toBe(replacement);
  expect(result.current.state.isDialogOpen).toBe(false);
});

it("keeps the dialog open for a new alias entered during a successful logo upload", async () => {
  const saved = merchant("created", null);
  const uploading = pendingResponse();
  apiCall.mockResolvedValueOnce({ data: { merchant: saved } }).mockReturnValueOnce(uploading.promise);
  const result = setup();
  act(() => result.current.actions.openCreate());
  act(() => {
    result.current.actions.setMerchantForm((form) => ({ ...form, name: saved.name }));
    result.current.actions.setLogoFile(logo);
  });
  let saving!: Promise<void>;
  act(() => { saving = result.current.actions.handleSaveMerchant(); });
  await waitFor(() => {
    expect(apiCall).toHaveBeenCalledTimes(2);
    expect(result.current.state.editingMerchant?.id).toBe(saved.id);
  });
  act(() => result.current.actions.setAliasInput("New alias"));
  await act(async () => {
    uploading.resolve({ data: { merchant: { ...saved, logoUrl: NEW }, logoUrl: NEW } });
    await saving;
  });

  expect(result.current.state.isDialogOpen).toBe(true);
  expect(result.current.state.aliasInput).toBe("New alias");
  expect(result.current.state.merchantForm.logoUrl).toBe(NEW);
  expect(result.current.state.logoFile).toBeNull();
});

it("leaves a later draft alone when a closed create request resolves", async () => {
  const creating = pendingResponse();
  apiCall.mockReturnValueOnce(creating.promise);
  const result = setup();
  act(() => result.current.actions.openCreate());
  act(() => {
    result.current.actions.setMerchantForm((form) => ({ ...form, name: "Original" }));
    result.current.actions.setLogoFile(logo);
  });
  let saving!: Promise<void>;
  act(() => { saving = result.current.actions.handleSaveMerchant(); });
  act(() => result.current.actions.setDialogOpen(false));
  act(() => result.current.actions.openCreate());
  act(() => {
    result.current.actions.setMerchantForm((form) => ({ ...form, name: "Another draft" }));
    result.current.actions.setLogoFile(logo);
  });
  await act(async () => { creating.resolve({ data: { merchant: merchant("created", null) } }); await saving; });
  expect(apiCall).toHaveBeenCalledTimes(1);
  expect(result.current.state.isDialogOpen).toBe(true);
  expect(result.current.state.editingMerchant).toBeNull();
  expect(result.current.state.merchantForm.name).toBe("Another draft");
  expect(result.current.state.logoFile).toBe(logo);
});

it("leaves a reopened draft for the same merchant alone when the earlier save's upload resolves", async () => {
  const saved = merchant("created", OLD);
  const firstUpload = pendingResponse();
  apiCall.mockResolvedValueOnce({ data: { merchant: saved } }).mockReturnValueOnce(firstUpload.promise);
  const result = setup();
  act(() => result.current.actions.openEdit(saved));
  act(() => result.current.actions.setLogoFile(logo));
  let saving!: Promise<void>;
  act(() => { saving = result.current.actions.handleSaveMerchant(); });
  await waitFor(() => expect(apiCall).toHaveBeenCalledTimes(2));
  act(() => result.current.actions.setDialogOpen(false));
  act(() => result.current.actions.openEdit(saved));
  act(() => result.current.actions.setLogoFile(logo));
  await act(async () => { firstUpload.resolve({ data: { merchant: saved, logoUrl: NEW } }); await saving; });
  expect(result.current.state.isDialogOpen).toBe(true);
  expect(result.current.state.merchantForm.logoUrl).toBe(OLD);
  expect(result.current.state.logoFile).toBe(logo);
});

it("saving the form after an upload keeps the uploaded logo", async () => {
  apiCall.mockImplementation(async (path: string) => (path.endsWith("/logo")
    ? { data: { merchant: merchant("a", NEW), logoUrl: NEW } } : { data: { merchant: merchant("a", NEW) } }));
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", OLD)));
  act(() => result.current.actions.setLogoFile(logo));
  await act(async () => { await result.current.actions.handleUploadLogo(); });
  expect(result.current.state.merchantForm.logoUrl).toBe(NEW);
  await act(async () => { await result.current.actions.handleSaveMerchant(); });
  expect([undefined, NEW]).toContain(savedLogo());
});

it("saving the form after removing the logo does not bring it back", async () => {
  apiCall.mockResolvedValue({ data: { merchant: merchant("a", null) } });
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", OLD)));
  await act(async () => { await result.current.actions.handleRemoveLogo(); });
  expect(result.current.state.merchantForm.logoUrl).toBe("");
  await act(async () => { await result.current.actions.handleSaveMerchant(); });
  expect([undefined, null]).toContain(savedLogo());
});

it("retains a newer file and URL selected while a direct removal was pending", async () => {
  const removal = pendingResponse();
  const replacement = new File(["y"], "replacement.png", { type: "image/png" });
  apiCall.mockReturnValueOnce(removal.promise);
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", OLD)));
  act(() => result.current.actions.setLogoFile(logo));
  let removing!: Promise<void>;
  act(() => { removing = result.current.actions.handleRemoveLogo(); });

  act(() => {
    result.current.actions.setLogoFile(replacement);
    result.current.actions.setMerchantForm((form) => ({ ...form, logoUrl: NEW }));
  });
  await act(async () => { removal.resolve({ data: { merchant: merchant("a", null) } }); await removing; });

  expect(result.current.state.editingMerchant?.logoUrl).toBeNull();
  expect(result.current.state.logoFile).toBe(replacement);
  expect(result.current.state.merchantForm.logoUrl).toBe(NEW);
});

it.each(["a", "b"])("a direct upload leaves a reopened merchant %s draft alone", async (reopenedId) => {
  let finish: (value: unknown) => void = () => {};
  apiCall.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", OLD)));
  act(() => result.current.actions.setLogoFile(logo));
  await act(async () => { result.current.actions.handleUploadLogo(); });
  act(() => result.current.actions.openEdit(merchant(reopenedId, null)));
  act(() => result.current.actions.setLogoFile(logo));
  await act(async () => { finish({ data: { merchant: merchant("a", NEW), logoUrl: NEW } }); });
  expect(result.current.state.merchantForm.logoUrl).toBe("");
  expect(result.current.state.logoFile).toBe(logo);
});

it("a refused alias or logo stays in the form to correct", async () => {
  apiCall.mockRejectedValue(new Error("refused"));
  const result = setup();
  act(() => result.current.actions.openEdit(merchant("a", null)));
  act(() => { result.current.actions.setAliasInput("Taken name"); result.current.actions.setLogoFile(logo); });
  await act(async () => { result.current.actions.handleAddAlias(); await result.current.actions.handleUploadLogo(); });
  expect(result.current.state.aliasInput).toBe("Taken name");
  expect(result.current.state.logoFile).toBe(logo);
});
