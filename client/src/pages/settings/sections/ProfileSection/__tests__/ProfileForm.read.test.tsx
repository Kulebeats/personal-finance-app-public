import { act, cleanup, fireEvent, render, renderHook, screen, waitFor } from "@testing-library/react";
import { onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { clearCsrfToken } from "@/lib/api";
import { activateOperationLifetime, createOperationLifetime, retireOperationLifetime } from "@/lib/operation-lifetime";
import { useUpdateProfile } from "@/hooks/use-settings";
import { ProfileForm } from "../ProfileForm";
import { profileKey } from "../profile-read";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const emptyProfile = {
  id: "owner", username: "owner", email: "owner@example.test",
  firstName: null, lastName: null, fullName: null, displayName: null, birthday: null,
  birthdayHideYear: false, timezone: null, gender: null, bio: null, nrc: null, occupation: null,
  phoneNumberMobile: null, phoneNumberWork: null, phoneNumberHome: null, address: null, socialLinks: null,
  annualIncome: null, incomeFrequency: null, employmentStatus: null, investmentGoal: null, riskTolerance: null,
  profilePictureUrl: null, bannerUrl: null,
};
const owner = {
  ...emptyProfile, firstName: "Amina", lastName: "Banda", fullName: "Amina Banda", birthday: "1989-02-03",
  gender: "female", timezone: "Africa/Lusaka", bio: "My private profile", phoneNumberMobile: "+260971234567",
  address: { addressLine1: "12 Market Road", city: "Lusaka", country: "ZM" },
  socialLinks: { linkedin: "", facebook: "", twitter: "", github: "", email: "profile@example.test", website: "" },
  annualIncome: "72000.00", incomeFrequency: "monthly",
};
const addressAtSave = { ...owner.address, addressLine2: "", state: "", postalCode: "" };
const acknowledged = { ...owner, address: addressAtSave, fullName: "My draft" };
const profileResponse = (profile: unknown) => Response.json({ success: true, data: { profile } });
const retryName = "Retry loading profile";
const saveButton = () => screen.getByRole("button", { name: "Save" });
const fullName = () => screen.getByRole("textbox", { name: /display name/i });
const lastName = () => screen.getByRole("textbox", { name: /last name/i });
const signIn = (subject = owner.id) => activateOperationLifetime(createOperationLifetime({ subject }));

let client: QueryClient;
let wasOnline: boolean;

function mount(responses: Array<Response | Promise<Response>>) {
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const reads = vi.fn(async () => {
    const response = responses.shift();
    if (!response) throw new Error("Unexpected profile GET");
    return response;
  });
  const writes: Array<{ body: Record<string, unknown>; subject: string | null }> = [];
  const put = vi.fn((): Response | Promise<Response> => profileResponse(owner));
  const token = vi.fn((): Response | Promise<Response> => Response.json({ csrfToken: "profile-test-token" }));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, options?: RequestInit) => {
    if (input === "/api/csrf-token") return token();
    if (input === "/api/settings/profile") {
      if (options?.method === "PUT") {
        writes.push({ body: JSON.parse(String(options.body)), subject: new Headers(options.headers).get("x-capital-subject") });
        return put();
      }
      if (!options?.method || options.method === "GET") return reads();
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  }));
  const profileForm = () => <QueryClientProvider client={client}><ProfileForm /></QueryClientProvider>;
  return { ...render(profileForm()), profileForm, reads, writes, put, token };
}

function expectNoEditor() {
  expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  expect(screen.queryByRole("tablist")).not.toBeInTheDocument();
  expect(screen.queryByRole("textbox", { name: /display name/i })).not.toBeInTheDocument();
}

beforeEach(() => {
  wasOnline = onlineManager.isOnline();
  onlineManager.setOnline(true);
  clearCsrfToken();
  vi.clearAllMocks();
  signIn();
});

afterEach(() => {
  cleanup();
  client?.clear();
  retireOperationLifetime();
  onlineManager.setOnline(wasOnline);
  clearCsrfToken();
  vi.unstubAllGlobals();
});

describe("verified profile reads", () => {
  it.each([
    { name: "a failed GET", reply: () => new Response(null, { status: 503 }) },
    { name: "an unsuccessful envelope", reply: () => Response.json({ success: false, data: { profile: owner } }) },
    { name: "missing response data", reply: () => Response.json({ success: true }) },
    { name: "a missing profile", reply: () => Response.json({ success: true, data: {} }) },
    { name: "a null profile", reply: () => profileResponse(null) },
    { name: "a malformed address", reply: () => profileResponse({ ...owner, address: { country: 42 } }) },
    { name: "a public-only profile with the signed subject", reply: () => profileResponse({ id: owner.id, fullName: owner.fullName }) },
    { name: "another user's profile", reply: () => profileResponse({ ...owner, id: "other" }) },
  ])("withholds the editor after $name until a GET retry loads the full own profile", async ({ reply }) => {
    const recovery = Promise.withResolvers<Response>();
    const { reads, writes } = mount([reply(), recovery.promise]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Your profile could not be loaded.");
    expectNoEditor();
    expect(writes).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: retryName }));
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    expectNoEditor();
    await act(async () => { recovery.resolve(profileResponse(owner)); });
    expect(await screen.findByRole("textbox", { name: /display name/i })).toHaveValue(owner.fullName);
    expect(saveButton()).toBeEnabled();
    expect(writes).toEqual([]);
  });

  it("shares the signed identity from an identity-only GET and holds the editor for a full read", async () => {
    const identity = { id: owner.id };
    const { writes } = mount([profileResponse(identity), profileResponse(owner)]);
    expect(await screen.findByRole("alert")).toHaveTextContent("Your profile could not be loaded.");
    expect(client.getQueryData(profileKey)).toEqual(identity);
    expectNoEditor();

    fireEvent.click(screen.getByRole("button", { name: retryName }));
    expect(await screen.findByRole("textbox", { name: /display name/i })).toHaveValue(owner.fullName);
    expect(writes).toEqual([]);
  });

  it("waits on a cold offline mount and accepts the full DTO with empty optional values on reconnect", async () => {
    onlineManager.setOnline(false);
    const reply = Promise.withResolvers<Response>();
    const { reads, writes } = mount([reply.promise]);
    expect(await screen.findByRole("status")).toHaveTextContent("Waiting for a connection to load your profile.");
    expect(reads).not.toHaveBeenCalled();
    expectNoEditor();

    await act(async () => { onlineManager.setOnline(true); });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
    expectNoEditor();
    await act(async () => { reply.resolve(profileResponse(emptyProfile)); });
    expect(await screen.findByRole("textbox", { name: /display name/i })).toHaveValue("");
    expect(saveButton()).toBeEnabled();
    expect(writes).toEqual([]);
  });

  it("preserves edits across a picture refresh and saves with the fresh untouched values", async () => {
    const refresh = Promise.withResolvers<Response>();
    const { reads, writes, put } = mount([profileResponse(owner), refresh.promise]);
    await screen.findByRole("textbox", { name: /display name/i });
    fireEvent.change(fullName(), { target: { value: "My draft" } });
    const form = fullName().closest("form")!;
    act(() => {
      void client.refetchQueries({ queryKey: profileKey, exact: true });
      fireEvent.submit(form);
    });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    expect(saveButton()).toBeDisabled();
    expect(writes).toEqual([]);

    const refreshed = { ...owner, lastName: "Phiri", profilePictureUrl: "/assets/profile.png" };
    await act(async () => { refresh.resolve(profileResponse(refreshed)); });
    await waitFor(() => expect(lastName()).toHaveValue("Phiri"));
    expect(fullName()).toHaveValue("My draft");
    put.mockReturnValueOnce(profileResponse({ ...refreshed, address: addressAtSave, fullName: "My draft" }));
    fireEvent.click(saveButton());
    await waitFor(() => expect(writes).toHaveLength(1));
    expect(writes[0]).toEqual({ subject: owner.id, body: expect.objectContaining({
      fullName: "My draft", lastName: "Phiri", birthday: owner.birthday,
      address: addressAtSave,
      annualIncome: owner.annualIncome, phoneNumberMobile: owner.phoneNumberMobile, socialLinks: owner.socialLinks,
    }) });
    expect(writes[0].body).not.toHaveProperty("profilePictureUrl");
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Profile updated successfully");
  });

  it.each([
    { name: "a refusal", response: () => new Response(null, { status: 403 }), expectedError: { status: 403 } },
    { name: "an identity-only refresh", response: () => profileResponse({ id: owner.id, fullName: "Partial" }), expectedError: { authorityWithheld: true } },
    { name: "a different subject", response: () => profileResponse({ ...owner, id: "other" }), expectedError: { authorityWithheld: true } },
  ])("keeps the verified cache and same-user draft through $name", async ({ response, expectedError }) => {
    const recovery = Promise.withResolvers<Response>();
    const { reads, writes } = mount([profileResponse(owner), response(), recovery.promise]);
    await screen.findByRole("textbox", { name: /display name/i });
    fireEvent.change(fullName(), { target: { value: "Keep my draft" } });
    const form = fullName().closest("form")!;
    await act(async () => {
      await client.refetchQueries({ queryKey: profileKey, exact: true });
      fireEvent.submit(form);
    });
    expect(await screen.findByRole("alert")).toHaveTextContent("Your profile could not be loaded.");
    expect(client.getQueryState(profileKey)?.error).toMatchObject(expectedError);
    expect(client.getQueryData(profileKey)).toEqual(owner);
    expectNoEditor();

    // A picture write can update the cache, but it cannot clear the failed read.
    act(() => { client.setQueryData(profileKey, { ...owner, profilePictureUrl: "/assets/profile.png" }); });
    expectNoEditor();
    expect(writes).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: retryName }));
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(3));
    await act(async () => { recovery.resolve(profileResponse({ ...owner, lastName: "Phiri" })); });
    expect(await screen.findByRole("textbox", { name: /display name/i })).toHaveValue("Keep my draft");
    expect(lastName()).toHaveValue("Phiri");
    expect(writes).toEqual([]);
  });

  it("blocks a stale submit and discards the old draft when the signed subject changes", async () => {
    const other = { ...owner, id: "other", fullName: "New user", lastName: "Zulu" };
    const recovery = Promise.withResolvers<Response>();
    const { reads, writes, rerender, profileForm } = mount([profileResponse(owner), recovery.promise]);
    await screen.findByRole("textbox", { name: /display name/i });
    fireEvent.change(fullName(), { target: { value: "Only for Amina" } });
    const oldForm = fullName().closest("form")!;
    act(() => {
      signIn(other.id);
      fireEvent.submit(oldForm);
    });
    rerender(profileForm());
    expectNoEditor();
    expect(writes).toEqual([]);

    fireEvent.click(screen.getByRole("button", { name: retryName }));
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    await act(async () => { recovery.resolve(profileResponse(other)); });
    expect(await screen.findByRole("textbox", { name: /display name/i })).toHaveValue("New user");
    expect(lastName()).toHaveValue("Zulu");
    expect(writes).toEqual([]);
  });
});

describe("verified profile saves", () => {
  async function editProfile() {
    const input = await screen.findByRole("textbox", { name: /display name/i });
    fireEvent.change(input, { target: { value: "My draft" } });
    fireEvent.click(saveButton());
  }

  it("accepts decimal storage precision and explicit clears through the existing mutation API", async () => {
    const { put, writes } = mount([profileResponse(owner)]);
    await screen.findByRole("textbox", { name: /display name/i });
    const { result } = renderHook(() => useUpdateProfile(), {
      wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>,
    });
    const saved = { ...owner, annualIncome: "1200.00", phoneNumberMobile: null, employmentStatus: null };
    put.mockReturnValueOnce(profileResponse(saved));
    const data = { annualIncome: "1200", phoneNumberMobile: "", employmentStatus: "" };
    const onSuccess = vi.fn();
    await act(async () => {
      expect(await result.current.mutateAsync(data, { onSuccess })).toEqual(saved);
    });
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onSuccess.mock.calls[0][1]).toEqual(data);
    expect(writes).toEqual([{ subject: owner.id, body: data }]);
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Profile updated successfully");
  });

  it.each([
    { name: "an unsuccessful envelope", reply: () => Response.json({ success: false, data: { profile: acknowledged } }) },
    { name: "an absent profile", reply: () => Response.json({ success: true, data: {} }) },
    { name: "a null profile", reply: () => profileResponse(null) },
    { name: "another subject", reply: () => profileResponse({ ...acknowledged, id: "other" }) },
    { name: "an incomplete profile", reply: () => profileResponse({ id: owner.id, fullName: acknowledged.fullName }) },
    { name: "the old name", reply: () => profileResponse({ ...acknowledged, fullName: owner.fullName }) },
    { name: "a different income", reply: () => profileResponse({ ...acknowledged, annualIncome: "71000.00" }) },
    { name: "a changed address", reply: () => profileResponse({ ...acknowledged, address: { ...addressAtSave, city: "Ndola" } }) },
  ])("keeps the draft and good cache when the PUT returns $name", async ({ reply }) => {
    const { put, writes, reads } = mount([profileResponse(owner)]);
    put.mockReturnValueOnce(reply());
    await editProfile();
    await waitFor(() => expect(toast.error).toHaveBeenCalledTimes(1));
    expect(toast.success).not.toHaveBeenCalled();
    expect(client.getQueryData(profileKey)).toEqual(owner);
    expect(fullName()).toHaveValue("My draft");
    expect(reads).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    await waitFor(() => expect(saveButton()).toBeEnabled());
  });

  it("keeps the accepted save when an earlier GET returns late", async () => {
    const heldPut = Promise.withResolvers<Response>();
    const heldRead = Promise.withResolvers<Response>();
    const { put, writes, reads } = mount([profileResponse(owner), heldRead.promise]);
    put.mockReturnValueOnce(heldPut.promise);
    await editProfile();
    await waitFor(() => expect(writes).toHaveLength(1));
    let refresh!: Promise<void>;
    act(() => { refresh = client.refetchQueries({ queryKey: profileKey, exact: true }); });
    await waitFor(() => expect(reads).toHaveBeenCalledTimes(2));
    await act(async () => { heldPut.resolve(profileResponse(acknowledged)); });
    await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith("Profile updated successfully"));

    const stale = profileResponse(owner);
    const decode = vi.spyOn(stale, "json");
    await act(async () => { heldRead.resolve(stale); await refresh; });
    await waitFor(() => expect(decode).toHaveBeenCalledTimes(1));
    await act(async () => { await decode.mock.results[0].value; });
    expect(client.getQueryData(profileKey)).toEqual(acknowledged);
    expect(fullName()).toHaveValue("My draft");
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each([false, true])("preserves a newer full read while the PUT reply is held (changes confirmed: %s)", async (agrees) => {
    const heldPut = Promise.withResolvers<Response>();
    const newer = {
      ...acknowledged,
      fullName: agrees ? acknowledged.fullName : "Newer display name",
      profilePictureUrl: "/assets/new-avatar.png",
    };
    const { put, writes } = mount([profileResponse(owner), profileResponse(newer)]);
    put.mockReturnValueOnce(heldPut.promise);
    await editProfile();
    await waitFor(() => expect(writes).toHaveLength(1));
    await act(async () => { await client.refetchQueries({ queryKey: profileKey, exact: true }); });
    expect(client.getQueryData(profileKey)).toEqual(newer);

    await act(async () => { heldPut.resolve(profileResponse(acknowledged)); });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(client.getQueryData(profileKey)).toEqual(newer);
    expect(fullName()).toHaveValue("My draft");
    expect(toast.success).toHaveBeenCalledTimes(agrees ? 1 : 0);
    expect(toast.error).toHaveBeenCalledTimes(agrees ? 0 : 1);
  });

  it.each(["refusal", "disconnect"] as const)("retires a held token save after %s and needs a new Save", async (change) => {
    const heldToken = Promise.withResolvers<Response>();
    const { put, writes, token } = mount([profileResponse(owner), new Response(null, { status: 403 }), profileResponse(owner)]);
    token.mockReturnValueOnce(heldToken.promise);
    await editProfile();
    await waitFor(() => expect(token).toHaveBeenCalledTimes(1));
    await act(async () => {
      if (change === "refusal") {
        await client.refetchQueries({ queryKey: profileKey, exact: true });
        await client.refetchQueries({ queryKey: profileKey, exact: true });
      } else {
        onlineManager.setOnline(false);
        onlineManager.setOnline(true);
      }
      heldToken.resolve(Response.json({ csrfToken: "profile-test-token" }));
    });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(writes).toEqual([]);
    expect(fullName()).toHaveValue("My draft");
    expect(toast.success).not.toHaveBeenCalled();
    put.mockReturnValueOnce(profileResponse(acknowledged));
    fireEvent.click(saveButton());
    await waitFor(() => expect(toast.success).toHaveBeenCalledExactlyOnceWith("Profile updated successfully"));
    expect(writes).toHaveLength(1);
  });

  it.each([403, 500])("does not show a stale PUT status %s after the signed subject changes", async status => {
    const other = { ...owner, id: "other", fullName: "New user", lastName: "Zulu" };
    const heldPut = Promise.withResolvers<Response>();
    const { put, writes, rerender, profileForm } = mount([profileResponse(owner), profileResponse(other)]);
    put.mockReturnValueOnce(heldPut.promise);
    await editProfile();
    await waitFor(() => expect(writes).toHaveLength(1));

    signIn(other.id);
    rerender(profileForm());
    expectNoEditor();
    fireEvent.click(screen.getByRole("button", { name: retryName }));
    expect(await screen.findByRole("textbox", { name: /display name/i })).toHaveValue("New user");
    await act(async () => { heldPut.resolve(new Response(null, { status })); });
    await waitFor(() => expect(saveButton()).toBeEnabled());
    expect(fullName()).toHaveValue("New user");
    expect(client.getQueryData(profileKey)).toEqual(other);
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    expect(writes).toHaveLength(1);
  });
});
