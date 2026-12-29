import { act, screen, waitFor } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import {
  account, csrf, draftName, entryToast, household, ineligibleAccounts, json, key, peer, refused, setup, subject,
} from "./grzEntryFixture";

const retry = () => screen.findByRole("button", { name: /^(try again|retry)\b/i });
describe.each(["bond", "bill"] as const)("%s entry account reads", (kind) => {
  it("recovers a cold refusal via a signed read and offers only eligible accounts", async () => {
    const view = setup(kind, () => refused(403, "FORBIDDEN"));
    const retryButton = await retry();
    expect(screen.queryByText(/add a ZMW asset account first/i)).not.toBeInTheDocument();
    expect(screen.queryByText("Synthetic internal diagnostic")).not.toBeInTheDocument();
    view.accountRead.mockImplementationOnce(() => json([account, ...ineligibleAccounts]));
    await view.user.click(retryButton);
    await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
    const reads = view.calls.filter(({ path }) => path === "/api/accounts");
    expect(reads).toHaveLength(2);
    for (const { init, method } of reads) {
      const headers = new Headers(init?.headers);
      expect(method).toBe("GET");
      expect(headers.get("x-capital-subject")).toBe(subject);
      expect(headers.get("x-capital-household")).toBe(household);
    }
    expect(view.tokenRead).not.toHaveBeenCalled();
    expect(view.onPost).not.toHaveBeenCalled();
    await view.openPicker();
    const eligible = await screen.findByRole("option", { name: "Fixture cash (ZMW)" });
    for (const row of ineligibleAccounts) {
      expect(screen.queryByRole("option", { name: new RegExp(`^${row.name}\\b`) })).not.toBeInTheDocument();
    }
    await view.user.click(eligible);
    await view.expectSaved(account.id);
  });
  it("withdraws selected data on a warm refusal, including through a held retry of the same ID", async () => {
    const view = setup(kind);
    await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
    expect(view.client.getQueryData(key)).toEqual([account]);
    await view.choose();
    view.accountRead.mockImplementationOnce(() => refused(403, "FORBIDDEN"));
    await view.refresh();
    await retry();
    if (kind === "bond") {
      await view.openPicker();
      expect(screen.getByRole("option", { name: "No custody account" })).toBeVisible();
      expect(screen.queryByRole("option", { name: /Fixture cash/ })).not.toBeInTheDocument();
      await view.user.keyboard("{Escape}");
    } else expect(view.select()).toBeDisabled();
    expect(view.select()).not.toHaveTextContent(account.name);
    expect(view.button()).toBeDisabled();
    await view.submitForm();
    const pending = Promise.withResolvers<Response>();
    view.accountRead.mockReturnValueOnce(pending.promise);
    try {
      await view.user.click(await retry());
      await waitFor(() => expect(view.accountRead).toHaveBeenCalledTimes(3));
      expect(view.select()).not.toHaveTextContent(account.name);
      expect(view.button()).toBeDisabled();
      await view.submitForm();
      expect(view.calls.every(({ method, path }) => method === "GET" && path === "/api/accounts")).toBe(true);
      view.expectNoSuccess();
    } finally {
      await act(async () => { pending.resolve(json([account])); });
    }
    await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
    expect(view.select()).not.toHaveTextContent(account.name);
    await view.submitForm();
    expect(view.onPost).not.toHaveBeenCalled();
    await view.choose();
    await view.expectSaved(account.id);
  });
  it.each([false, true])("withdrawal prevents dispatch with replacement CSRF = %s", async (replacement) => {
    const view = setup(kind);
    await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
    await view.choose();
    const pending = Promise.withResolvers<Response>();
    if (replacement) {
      view.tokenRead.mockImplementationOnce(() => csrf("refused-token"));
      view.onPost.mockImplementationOnce(() => refused(403, "CSRF_INVALID"));
    }
    view.tokenRead.mockReturnValueOnce(pending.promise);
    try {
      await view.user.click(view.button());
      await waitFor(() => expect(view.tokenRead).toHaveBeenCalledTimes(replacement ? 2 : 1));
      expect(view.onPost).toHaveBeenCalledTimes(replacement ? 1 : 0);
      view.accountRead.mockImplementationOnce(() => json([]));
      await view.refresh();
      expect(view.client.getQueryData(key)).toEqual([]);
      if (replacement) await view.refresh(); // The same account returns before the new token.
    } finally {
      await act(async () => { pending.resolve(csrf("fresh-token")); });
    }
    await waitFor(() => expect(view.client.isMutating()).toBe(0));
    expect(view.onPost).toHaveBeenCalledTimes(replacement ? 1 : 0);
    view.expectNoSuccess();
    if (!replacement) await view.refresh();
    expect(view.select()).not.toHaveTextContent(account.name);
    await view.choose();
    await view.expectSaved(account.id, replacement ? 1 : 0);
  });
  it.each(["malformed", "wrong account"])("keeps the draft after a %s 201 without resending", async (reply) => {
    const view = setup(kind);
    await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
    await view.choose();
    const normalResponse = view.onPost.getMockImplementation();
    if (!normalResponse) throw new Error("Missing creation response fixture");
    view.onPost.mockImplementationOnce(data => reply === "malformed"
      ? json({ status: "active" }, 201)
      : normalResponse({ ...data, accountId: peer }));
    await view.user.click(view.button());
    await waitFor(() => expect(view.onPost).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(view.client.isMutating()).toBe(0));
    expect(view.onPost).toHaveBeenCalledTimes(1);
    view.expectNoSuccess();
  });
});
it("distinguishes a deliberate unlinked bond from a revoked custody selection", async () => {
  const view = setup("bond");
  await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
  await view.choose();
  await view.choose("No custody account");
  await view.expectSaved();
});
it("keeps an initial paused settlement read out of the empty and submittable states", async () => {
  onlineManager.setOnline(false);
  const view = setup("bill");
  await waitFor(() => expect(view.client.getQueryState(key)?.fetchStatus).toBe("paused"));
  expect(screen.queryByText(/add a ZMW asset account first/i)).not.toBeInTheDocument();
  expect(view.button()).toBeDisabled();
  await view.submitForm();
  expect(view.accountRead).not.toHaveBeenCalled();
  expect(view.tokenRead).not.toHaveBeenCalled();
  expect(view.onPost).not.toHaveBeenCalled();
  await act(async () => { onlineManager.setOnline(true); });
  await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
  await view.choose();
  await view.expectSaved(account.id);
});

const checkSecurities = expect.objectContaining({ description: expect.stringMatching(/check your securities/i) });
const lateReplies = [
  { label: "while closed", close: true, reopen: false, edit: false },
  { label: "after reopening the unchanged draft", close: true, reopen: true, edit: false },
  { label: "after reopening and editing", close: true, reopen: true, edit: true },
  { label: "after editing in the open dialog", close: false, reopen: false, edit: true },
];

describe.each(["bond", "bill"] as const)("%s entry replies", (kind) => {
  it.each(lateReplies)("handles a valid acknowledgment $label", async ({ close, reopen, edit }) => {
    const view = setup(kind);
    await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
    await view.choose();
    const pending = Promise.withResolvers<Response>();
    const acknowledge = view.onPost.getMockImplementation();
    if (!acknowledge) throw new Error("Missing creation response fixture");
    view.onPost.mockReturnValueOnce(pending.promise);
    const reopenDialog = async () => {
      await view.user.click(screen.getByRole("button", { name: "Record fixture security" }));
      await screen.findByRole("dialog");
    };
    try {
      await view.user.click(view.button());
      await waitFor(() => expect(view.onPost).toHaveBeenCalledTimes(1));
      const [submitted] = view.onPost.mock.calls[0];
      expect(submitted).toMatchObject({ [view.config.nameKey]: draftName, accountId: account.id, purchasePrice: "970" });
      if (close) {
        await view.user.click(screen.getByRole("button", { name: "Cancel" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      }
      if (reopen) await reopenDialog();
      if (!close || reopen) expect(screen.getByLabelText(view.config.name)).toHaveValue(draftName);
      if (edit) {
        view.fill(view.config.name, "New purchase draft");
        view.fill(view.config.price, "975.25");
      }
      const response = await acknowledge(submitted);
      await act(async () => { pending.resolve(response); });
      await waitFor(() => expect(view.client.isMutating()).toBe(0));
      // Only the deliberate Cancel may close this dialog. The old submit callback must stay retired.
      expect(view.onOpenChange.mock.calls.filter(([open]) => open === false)).toHaveLength(close ? 1 : 0);
      expect(view.success).not.toHaveBeenCalled();
      if (close && !reopen) {
        expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
        await reopenDialog();
      }
      expect(screen.getByRole("dialog")).toBeVisible();
      expect(screen.getByLabelText(view.config.name)).toHaveValue(edit ? "New purchase draft" : "");
      expect(screen.getByLabelText(view.config.price)).toHaveValue(edit ? 975.25 : 0);
      if (edit) expect(view.select()).toHaveTextContent(account.name);
      else expect(view.select()).not.toHaveTextContent(account.name);
      expect(view.onPost).toHaveBeenCalledTimes(1);
    } finally {
      pending.resolve(refused(503, "SERVICE_UNAVAILABLE"));
    }
  });

  it.each([false, true])("replaces a pre-write list request after a truncated reply = %s", async (truncated) => {
    const earlier = Promise.withResolvers<Response>();
    const fresh = Promise.withResolvers<Response>();
    const view = setup(kind, undefined, () => earlier.promise);
    const listKey = view.config.listKey;
    try {
      await waitFor(() => expect(view.securitiesRead).toHaveBeenCalledTimes(1));
      expect(view.client.getQueryState(listKey)).toMatchObject({ status: "pending", fetchStatus: "fetching", data: undefined });
      await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
      await view.choose();
      const acknowledge = view.onPost.getMockImplementation();
      if (!acknowledge) throw new Error("Missing creation response fixture");
      if (truncated) view.onPost.mockReturnValueOnce(new Response('{"success":true,"data":', {
        status: 201, headers: { "Content-Type": "application/json" },
      }));
      view.securitiesRead.mockReturnValueOnce(fresh.promise);
      await view.user.click(view.button());
      await waitFor(() => expect(view.securitiesRead).toHaveBeenCalledTimes(2));
      await waitFor(() => expect(view.client.isMutating()).toBe(0));
      if (truncated) {
        view.expectNoSuccess();
        expect(entryToast).toHaveBeenCalledWith(checkSecurities);
      } else expect(view.success).toHaveBeenCalledTimes(1);
      expect(view.client.getQueryState(listKey)?.fetchStatus).toBe("fetching");
      expect(view.onPost).toHaveBeenCalledTimes(1);
      const response = await acknowledge(view.onPost.mock.calls[0][0]);
      const { data: record } = await response.json();
      await act(async () => { fresh.resolve(json([record])); });
      const expectedData = kind === "bond" ? { items: [record], policy: null } : [record];
      await waitFor(() => expect(view.client.getQueryData(listKey)).toEqual(expectedData));
      const outdated = json([]);
      const readOutdated = vi.spyOn(outdated, "json");
      await act(async () => { earlier.resolve(outdated); });
      await waitFor(() => expect(readOutdated).toHaveBeenCalledTimes(1));
      await act(async () => { await readOutdated.mock.results[0].value; });
      expect(view.client.getQueryState(listKey)).toMatchObject({ data: expectedData, isInvalidated: false });
      expect(view.onPost).toHaveBeenCalledTimes(1);
      const signedReads = view.calls.filter(({ path, method }) => path === view.config.path && method === "GET");
      expect(signedReads).toHaveLength(2);
      for (const { init } of signedReads) {
        const headers = new Headers(init?.headers);
        expect(headers.get("x-capital-subject")).toBe(subject);
        expect(headers.get("x-capital-household")).toBe(household);
      }
    } finally {
      earlier.resolve(json([]));
      fresh.resolve(json([]));
    }
  });
  it("ignores a late reply after the signed context retires", async () => {
    const view = setup(kind, undefined, () => json([]));
    await waitFor(() => expect(view.client.getQueryState(view.config.listKey)?.status).toBe("success"));
    await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
    await view.choose();
    const pending = Promise.withResolvers<Response>();
    const acknowledge = view.onPost.getMockImplementation();
    if (!acknowledge) throw new Error("Missing creation response fixture");
    view.onPost.mockReturnValueOnce(pending.promise);
    try {
      await view.user.click(view.button());
      await waitFor(() => expect(view.onPost).toHaveBeenCalledTimes(1));
      view.retireContext();
      const response = await acknowledge(view.onPost.mock.calls[0][0]);
      await act(async () => { pending.resolve(response); });
      await waitFor(() => expect(view.client.isMutating()).toBe(0));
      expect(view.securitiesRead).toHaveBeenCalledTimes(1);
      expect(view.onPost).toHaveBeenCalledTimes(1);
      expect(entryToast).not.toHaveBeenCalled();
      expect(view.success).not.toHaveBeenCalled();
      expect(view.onOpenChange).not.toHaveBeenCalledWith(false);
    } finally { pending.resolve(refused(503, "SERVICE_UNAVAILABLE")); }
  });
  it.each(["lost reply", "before send", "refused CSRF retry", "validation refusal"] as const)(
    "distinguishes an uncertain write from a definitive outcome: %s", async (outcome) => {
      const view = setup(kind, undefined, () => json([]));
      await waitFor(() => expect(view.client.getQueryState(view.config.listKey)?.status).toBe("success"));
      await waitFor(() => expect(view.client.getQueryState(key)?.status).toBe("success"));
      await view.choose();
      if (outcome === "lost reply") view.onPost.mockRejectedValueOnce(new TypeError("Synthetic internal diagnostic"));
      else if (outcome === "before send") view.tokenRead.mockImplementationOnce(() => refused(503, "SERVICE_UNAVAILABLE"));
      else if (outcome === "refused CSRF retry") {
        view.onPost.mockImplementationOnce(() => refused(403, "CSRF_INVALID"));
        view.tokenRead.mockImplementationOnce(() => csrf()).mockImplementationOnce(() => refused(503, "SERVICE_UNAVAILABLE"));
      } else view.onPost.mockImplementationOnce(() => refused(422, "VALIDATION_ERROR"));
      await view.user.click(view.button());
      await waitFor(() => expect(entryToast).toHaveBeenCalled());
      await waitFor(() => expect(view.client.isMutating()).toBe(0));
      if (outcome === "lost reply") {
        await waitFor(() => expect(view.securitiesRead).toHaveBeenCalledTimes(2));
        expect(entryToast).toHaveBeenCalledWith(checkSecurities);
      } else {
        expect(view.securitiesRead).toHaveBeenCalledTimes(1);
        expect(entryToast).not.toHaveBeenCalledWith(checkSecurities);
      }
      expect(view.tokenRead).toHaveBeenCalledTimes(outcome === "refused CSRF retry" ? 2 : 1);
      expect(view.onPost).toHaveBeenCalledTimes(outcome === "before send" ? 0 : 1);
      expect(entryToast).not.toHaveBeenCalledWith(expect.objectContaining({
        description: expect.stringContaining("Synthetic internal diagnostic"),
      }));
      view.expectNoSuccess();
    },
  );
});
