import type { ChangeEvent, RefObject } from "react";
import { Plus, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";

interface NewTransactionAttachmentsProps {
  manager: {
    attachments: File[];
    fileInputRef: RefObject<HTMLInputElement>;
    handleFileSelect: (event: ChangeEvent<HTMLInputElement>) => void;
    removeAttachment: (index: number) => void;
  };
}

/** Files to upload once a new transaction is saved. */
export function NewTransactionAttachments({ manager }: NewTransactionAttachmentsProps) {
  return (
    <div className="space-y-2">
      <div className="font-medium text-sm">
        Attachments (Optional)
      </div>
      <div className="flex flex-col gap-2">
        <input
          ref={manager.fileInputRef}
          type="file"
          className="hidden"
          accept=".jpg,.jpeg,.png,.pdf"
          multiple
          onChange={manager.handleFileSelect}
        />
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() =>
            manager.fileInputRef.current?.click()
          }
          className="w-fit"
        >
          <Plus className="mr-2 h-4 w-4" />
          Add files
        </Button>
        {manager.attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 mt-2">
            {manager.attachments.map((file, index) => (
              <div
                key={index}
                className="flex items-center gap-2 bg-muted px-2 py-1 rounded text-sm"
              >
                <span className="truncate max-w-[150px]">
                  {file.name}
                </span>
                <button
                  type="button"
                  onClick={() =>
                    manager.removeAttachment(index)
                  }
                  aria-label={`Remove ${file.name}`}
                  className="text-muted-foreground hover:text-destructive"
                >
                  <Trash2 className="h-3 w-3" />
                </button>
              </div>
            ))}
          </div>
        )}
      </div>
      <p className="text-[0.8rem] text-muted-foreground">
        Upload receipts or relevant documents (JPEG, PNG, PDF - max
        5MB each).
      </p>
    </div>
  );
}
