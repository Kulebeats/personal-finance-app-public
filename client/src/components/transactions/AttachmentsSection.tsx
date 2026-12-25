import { useRef, useState } from "react";
import { downloadProtectedResource, reportProtectedMediaError } from "@/lib/protected-media";
import { userErrorMessage } from "@/lib/errorCopy";
import { Paperclip, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmActionDialog } from "@/components/ConfirmActionDialog";
import { useToast } from "@/hooks/use-toast";
import {
  useAttachments,
  useUploadAttachment,
  useDeleteAttachment,
  type Attachment,
} from "@/hooks/useAttachments";
import { AttachmentRow } from "./AttachmentRow";
import { AttachmentPreviewModal } from "./AttachmentPreviewModal";

interface AttachmentsSectionProps {
  transactionId: string;
}

export function AttachmentsSection({ transactionId }: AttachmentsSectionProps) {
  const { toast } = useToast();
  const [isUploading, setIsUploading] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [previewIndex, setPreviewIndex] = useState(0);
  const [pendingDelete, setPendingDelete] = useState<Attachment | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewOpenerRef = useRef<HTMLElement | null>(null);
  const { data: attachments, isLoading, error, refetch } = useAttachments(transactionId);
  const uploadMutation = useUploadAttachment(transactionId);
  const deleteMutation = useDeleteAttachment(transactionId);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    // Clear the choice on a refusal, so the same file can be picked again.
    const refuse = (title: string, description: string) => {
      e.target.value = "";
      toast({ title, description, variant: "destructive" });
    };
    const validTypes = [
      "image/jpeg",
      "image/png",
      "image/jpg",
      "application/pdf",
    ];
    if (!validTypes.includes(file.type)) {
      refuse("File type not allowed", "Choose a JPG, PNG or PDF file.");
      return;
    }

    if (file.size > 5 * 1024 * 1024) {
      refuse("File too large", "Attachments must be 5MB or smaller.");
      return;
    }

    setIsUploading(true);
    try {
      await uploadMutation.mutateAsync(file);
    } finally {
      setIsUploading(false);
      e.target.value = ""; // Reset input
    }
  };

  const fileUrl = (attachmentId: string) =>
    `/api/transactions/${transactionId}/attachments/${attachmentId}/download`;

  const handleDownload = (attachment: Attachment) => {
    void downloadProtectedResource(fileUrl(attachment.id), attachment.originalFilename)
      .catch(reportProtectedMediaError);
  };

  const handlePreview = (index: number, opener: HTMLElement) => {
    previewOpenerRef.current = opener;
    setPreviewIndex(index);
    setPreviewOpen(true);
  };

  return (
    <div className="space-y-3">
      <div className="flex items-center justify-between">
        <div className="text-sm font-medium flex items-center gap-2">
          <Paperclip className="w-4 h-4" aria-hidden="true" />
          Attachments
        </div>
        <input
          ref={fileInputRef}
          type="file"
          accept=".jpg,.jpeg,.png,.pdf"
          onChange={handleFileChange}
          className="hidden"
          disabled={isUploading}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          className="max-md:min-h-11"
          aria-label={isUploading ? undefined : "Upload attachment"}
          disabled={isUploading}
          onClick={() => fileInputRef.current?.click()}
        >
          <Upload className="w-4 h-4 mr-2" aria-hidden="true" />
          {isUploading ? "Uploading..." : "Upload"}
        </Button>
      </div>

      {isLoading ? (
        <div className="text-sm text-muted-foreground">Loading...</div>
      ) : attachments && attachments.length > 0 ? (
        <div className="space-y-2">
          {attachments.map((attachment, index) => (
            <AttachmentRow
              key={attachment.id}
              attachment={attachment}
              downloadUrl={fileUrl(attachment.id)}
              isDeleting={deleteMutation.isPending}
              onPreview={(opener) => handlePreview(index, opener)}
              onDownload={() => handleDownload(attachment)}
              onDelete={() => setPendingDelete(attachment)}
            />
          ))}
        </div>
      ) : error && !attachments ? (
        <div className="space-y-2 text-sm">
          <p role="alert">Attachments could not be loaded. {userErrorMessage(error, "Try again in a moment.")}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void refetch()}>Try again</Button>
        </div>
      ) : (
        <div className="text-sm text-muted-foreground text-center py-4 border border-dashed rounded-lg">
          No attachments yet
        </div>
      )}

      <ConfirmActionDialog
        open={pendingDelete !== null}
        onOpenChange={(open) => { if (!open) setPendingDelete(null); }}
        title="Delete this attachment?"
        description={`${pendingDelete?.originalFilename ?? "The file"} is deleted for good. The transaction stays.`}
        confirmLabel="Delete attachment"
        onConfirm={() => { if (pendingDelete) deleteMutation.mutate(pendingDelete.id); }}
      />

      <AttachmentPreviewModal
        transactionId={transactionId}
        attachments={attachments || []}
        initialIndex={previewIndex}
        open={previewOpen}
        onOpenChange={setPreviewOpen}
        openerRef={previewOpenerRef}
      />
    </div>
  );
}
