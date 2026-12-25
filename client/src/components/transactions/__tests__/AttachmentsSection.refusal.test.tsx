/**
 * @vitest-environment jsdom
 *
 * NEW-37: a file that cannot be attached is refused in the app's own message,
 * nothing is uploaded, and the same file can be chosen again.
 */
import { fireEvent, render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AttachmentsSection } from "../AttachmentsSection";

const { toast, upload } = vi.hoisted(() => ({ toast: vi.fn(), upload: vi.fn() }));

vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));
vi.mock("@/hooks/useAttachments", () => ({
  useAttachments: () => ({ data: [], isLoading: false }),
  useUploadAttachment: () => ({ mutateAsync: upload }),
  useDeleteAttachment: () => ({ mutate: vi.fn(), isPending: false }),
}));

const TOO_LARGE = 5 * 1024 * 1024 + 1;

beforeEach(() => {
  toast.mockReset();
  upload.mockReset();
});

describe("attachment refusals", () => {
  it.each([
    ["a type that is not allowed", new File(["x"], "synthetic.txt", { type: "text/plain" }), "File type not allowed"],
    ["a file over 5MB", new File([new Uint8Array(TOO_LARGE)], "synthetic.png", { type: "image/png" }), "File too large"],
  ])("refuses %s", (_label, file, title) => {
    const { container } = render(<AttachmentsSection transactionId="synthetic" />);
    const input = container.querySelector<HTMLInputElement>('input[type="file"]')!;
    fireEvent.change(input, { target: { files: [file] } });

    expect(toast).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title, variant: "destructive" }));
    expect(upload).not.toHaveBeenCalled();
    expect(input.value).toBe("");
  });
});
