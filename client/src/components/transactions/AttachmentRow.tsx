import { Download, File, FileText, Trash2 } from "lucide-react";
import { ProtectedImage } from "@/components/session/ProtectedImage";
import { Button } from "@/components/ui/button";
import type { Attachment } from "@/hooks/useAttachments";

interface AttachmentRowProps {
  attachment: Attachment;
  downloadUrl: string;
  isDeleting: boolean;
  onPreview: (opener: HTMLElement) => void;
  onDownload: () => void;
  onDelete: () => void;
}

const BYTES_PER_KB = 1024;

/** One saved file: open it, download it or delete it. */
export function AttachmentRow({
  attachment,
  downloadUrl,
  isDeleting,
  onPreview,
  onDownload,
  onDelete,
}: AttachmentRowProps) {
  const name = attachment.originalFilename;
  const isImage = attachment.mimeType.startsWith("image/");
  const isPdf = attachment.mimeType === "application/pdf";
  const summary = (
    <>
      {isImage ? (
        <span className="block w-12 h-12 rounded overflow-hidden shrink-0 bg-muted border">
          <ProtectedImage src={downloadUrl} alt={name} className="w-full h-full object-cover" />
        </span>
      ) : isPdf ? (
        <span className="w-12 h-12 rounded flex items-center justify-center shrink-0 bg-muted border">
          <FileText className="w-6 h-6 text-muted-foreground" aria-hidden="true" />
        </span>
      ) : (
        <File className="w-4 h-4 text-muted-foreground shrink-0" aria-hidden="true" />
      )}
      <span className="flex flex-col min-w-0">
        <span className="text-sm truncate">{name}</span>
        <span className="text-xs text-muted-foreground">
          {(attachment.size / BYTES_PER_KB).toFixed(1)} KB
        </span>
      </span>
    </>
  );
  const summaryClass = "flex items-center gap-3 flex-1 min-w-0 text-left";

  return (
    <div className="flex items-center justify-between p-2 border rounded-lg">
      {isImage || isPdf ? (
        <button
          type="button"
          aria-label={`Preview ${name}`}
          className={`${summaryClass} rounded hover:bg-muted/50 transition-colors`}
          onClick={(event) => onPreview(event.currentTarget)}
        >
          {summary}
        </button>
      ) : (
        <div className={summaryClass}>{summary}</div>
      )}
      <div className="flex items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onDownload}
          className="h-8 w-8 max-md:h-11 max-md:w-11"
          title="Download"
          aria-label={`Download ${name}`}
        >
          <Download className="w-4 h-4" />
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={onDelete}
          disabled={isDeleting}
          className="h-8 w-8 max-md:h-11 max-md:w-11 hover:text-destructive"
          title="Delete"
          aria-label={`Delete ${name}`}
        >
          <Trash2 className="w-4 h-4" />
        </Button>
      </div>
    </div>
  );
}
