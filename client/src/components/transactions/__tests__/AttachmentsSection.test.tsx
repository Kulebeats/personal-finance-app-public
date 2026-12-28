/**
 * @vitest-environment jsdom
 *
 * NEW-37: the saved-files list of a transaction. Its buttons never submit the
 * edit form around it, a delete asks first, and a failed load says so.
 */
import { QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDataQueryClient } from "@/lib/queryClient";
import { AttachmentsSection } from "../AttachmentsSection";

const { toast, genericErrorToast, upload, remove, refetch, download, list } = vi.hoisted(() => ({
  toast: vi.fn(), genericErrorToast: vi.fn(), upload: vi.fn(), remove: vi.fn(),
  refetch: vi.fn(), download: vi.fn(), list: vi.fn(),
}));

vi.mock("sonner", () => ({ toast: { error: genericErrorToast } }));
vi.mock("@/lib/api", () => ({ apiCall: upload }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/hooks/useAttachments", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/hooks/useAttachments")>()),
  useAttachments: list,
  useDeleteAttachment: () => ({ mutate: remove, isPending: false }),
}));
vi.mock("@/lib/protected-media", () => ({
  downloadProtectedResource: download,
  reportProtectedMediaError: vi.fn(),
  useProtectedObjectUrl: (source: string | null) => ({ url: source ? `blob:synthetic${source}` : null, error: null }),
}));
vi.mock("@/components/session/ProtectedImage", () => ({
  ProtectedImage: ({ src, alt }: { src: string; alt: string }) => <img src={src} alt={alt} />,
}));

const TOO_LARGE = 5 * 1024 * 1024 + 1;
const receipt = {
  id: "file-1", transactionId: "txn-1", filename: "stored.png", originalFilename: "synthetic.png",
  mimeType: "image/png", size: 2048, url: "/api/transactions/txn-1/attachments/file-1/download", createdAt: "2026-01-01T00:00:00.000Z",
};
const submit = vi.fn((event: { preventDefault: () => void }) => event.preventDefault());

beforeEach(() => {
  vi.clearAllMocks();
  download.mockResolvedValue(undefined);
  list.mockReturnValue({ data: [receipt], isLoading: false, error: null, refetch });
});

const renderSection = (onBoundaryError?: (withdraw: boolean) => void) => render(
  <QueryClientProvider client={createDataQueryClient(onBoundaryError)}>
    <form onSubmit={submit}><AttachmentsSection transactionId="txn-1" /></form>
  </QueryClientProvider>,
);

describe("saved attachments", () => {
  it("downloads from the file's own address without saving the transaction", async () => {
    renderSection();
    await userEvent.setup().click(screen.getByRole("button", { name: "Download synthetic.png" }));

    expect(download).toHaveBeenCalledExactlyOnceWith(
      "/api/transactions/txn-1/attachments/file-1/download", "synthetic.png",
    );
    expect(submit).not.toHaveBeenCalled();
  });

  it("asks before it deletes", async () => {
    const user = userEvent.setup();
    renderSection();
    const trigger = screen.getByRole("button", { name: "Delete synthetic.png" });
    await user.click(trigger);
    const question = await screen.findByRole("alertdialog", { name: "Delete this attachment?" });
    expect(question).toHaveAccessibleDescription(/synthetic\.png/);
    await user.click(within(question).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    expect(remove).not.toHaveBeenCalled();

    await user.click(trigger);
    await user.click(await screen.findByRole("button", { name: "Delete attachment" }));
    expect(remove).toHaveBeenCalledExactlyOnceWith("file-1");
    expect(submit).not.toHaveBeenCalled();
  });

  it("previews from the keyboard and returns focus", async () => {
    const user = userEvent.setup();
    renderSection();
    const opener = screen.getByRole("button", { name: "Preview synthetic.png" });
    opener.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("dialog", { name: "synthetic.png" })).toBeInTheDocument();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("announces an image display failure and preserves keyboard download and navigation", async () => {
    const user = userEvent.setup();
    list.mockReturnValue({
      data: [receipt, { ...receipt, id: "file-2", originalFilename: "second.png" }],
      isLoading: false, error: null, refetch,
    });
    renderSection();
    const opener = screen.getByRole("button", { name: "Preview synthetic.png" });
    opener.focus();
    await user.keyboard("{Enter}");

    const preview = within(await screen.findByRole("dialog", { name: "synthetic.png" }));
    const downloadButton = preview.getByRole("button", { name: "Download attachment" });
    downloadButton.focus();
    fireEvent.error(preview.getByRole("img", { name: "synthetic.png" }));

    expect(preview.getByRole("alert")).toHaveTextContent("This image could not be displayed.");
    expect(preview.queryByRole("img", { name: "synthetic.png" })).not.toBeInTheDocument();
    expect(downloadButton).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(download).toHaveBeenCalledExactlyOnceWith(
      "/api/transactions/txn-1/attachments/file-1/download", "synthetic.png",
    );
    expect(submit).not.toHaveBeenCalled();

    await user.keyboard("{ArrowRight}");
    expect(await screen.findByRole("dialog", { name: "second.png" })).toBeInTheDocument();
    expect(preview.getByRole("img", { name: "second.png" })).toBeInTheDocument();
    expect(preview.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("offers a PDF as a download, since the site allows no embedded frames", async () => {
    const user = userEvent.setup();
    list.mockReturnValue({
      data: [{ ...receipt, id: "file-2", originalFilename: "synthetic.pdf", mimeType: "application/pdf" }],
      isLoading: false, error: null, refetch,
    });
    renderSection();
    await user.click(screen.getByRole("button", { name: "Preview synthetic.pdf" }));
    const preview = await screen.findByRole("dialog", { name: "synthetic.pdf" });
    expect(document.querySelector("iframe")).toBeNull();
    await user.click(within(preview).getByRole("button", { name: "Download to view" }));

    expect(download).toHaveBeenCalledExactlyOnceWith(
      "/api/transactions/txn-1/attachments/file-2/download", "synthetic.pdf",
    );
  });

  it("says the list could not be loaded, not that it is empty", async () => {
    list.mockReturnValue({ data: undefined, isLoading: false, error: new Error("synthetic"), refetch });
    renderSection();

    expect(screen.getByRole("alert")).toHaveTextContent("Attachments could not be loaded.");
    expect(screen.queryByText("No attachments yet")).not.toBeInTheDocument();
    await userEvent.setup().click(screen.getByRole("button", { name: "Try again" }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it.each([
    ["a type that is not allowed", new File(["x"], "synthetic.txt", { type: "text/plain" }), "File type not allowed"],
    ["a file over 5MB", new File([new Uint8Array(TOO_LARGE)], "large.png", { type: "image/png" }), "File too large"],
  ])("refuses %s", (_label, file, title) => {
    const { container } = renderSection();
    fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });

    expect(toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title, variant: "destructive" }));
    expect(upload).not.toHaveBeenCalled();
  });

  it("announces a refused upload once and lets the same file be chosen again", async () => {
    const response = Promise.withResolvers<never>();
    upload.mockReturnValueOnce(response.promise).mockResolvedValueOnce({ success: true, data: receipt });
    const boundary = vi.fn();
    const user = userEvent.setup();
    const { container } = renderSection(boundary);
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    const file = new File(["synthetic payload"], "synthetic.png", { type: "image/png" });

    await user.upload(input, file);
    expect(await screen.findByRole("button", { name: "Uploading..." })).toBeDisabled();
    response.reject(Object.assign(new Error("Internal refusal detail"), { status: 403, code: "FORBIDDEN" }));

    expect(await screen.findByRole("button", { name: "Upload attachment" })).toBeEnabled();
    expect(input).toHaveValue("");
    expect(toast).toHaveBeenCalledExactlyOnceWith({
      title: "Upload failed",
      description: "You don't have permission to do this in this household.",
      variant: "destructive",
    });
    expect(genericErrorToast).not.toHaveBeenCalled();
    expect(boundary).toHaveBeenCalledExactlyOnceWith(false);

    await user.upload(input, file);
    await waitFor(() => expect(toast).toHaveBeenLastCalledWith(expect.objectContaining({ title: "Attachment uploaded" })));
    expect(upload).toHaveBeenCalledTimes(2);
    expect(submit).not.toHaveBeenCalled();
  });
});
