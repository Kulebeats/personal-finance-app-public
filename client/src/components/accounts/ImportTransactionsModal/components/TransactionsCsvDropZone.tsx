// ImportTransactionsModal: drag-and-drop / browse zone and the CSV format note.
// Presentational: the modal owns the file, the read-version guards and every handler.
import { Button } from "@/components/ui/button";
import { Upload, FileText, X } from "lucide-react";
import { cn } from "@/lib/utils";

interface TransactionsCsvDropZoneProps {
  file: File | null;
  parsedData: readonly unknown[];
  displayedError: string | null;
  isDragging: boolean;
  setIsDragging: (isDragging: boolean) => void;
  handleDrop: (e: React.DragEvent) => void;
  replaceFile: (next: File | null) => unknown;
  handleFileSelect: (selectedFile: File) => void;
}

export function TransactionsCsvDropZone({
  file,
  parsedData,
  displayedError,
  isDragging,
  setIsDragging,
  handleDrop,
  replaceFile,
  handleFileSelect,
}: TransactionsCsvDropZoneProps) {
  return (
    <div
      className={cn(
        "border-2 border-dashed rounded-lg p-8 text-center transition-colors",
        isDragging
          ? "border-primary bg-primary/5"
          : "border-muted-foreground/25 hover:border-muted-foreground/50",
        file && parsedData.length > 0 && !displayedError && "border-emerald-500 bg-emerald-50"
      )}
      onDragOver={(e) => {
        e.preventDefault();
        setIsDragging(true);
      }}
      onDragLeave={() => setIsDragging(false)}
      onDrop={handleDrop}
    >
      {file ? (
        <div className="space-y-2">
          <FileText className="w-10 h-10 mx-auto text-emerald-600" />
          <p className="font-medium text-foreground">{file.name}</p>
          <p className="text-sm text-muted-foreground">
            {parsedData.length} transactions found
          </p>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => replaceFile(null)}
          >
            <X className="w-4 h-4 mr-1" />
            Remove
          </Button>
        </div>
      ) : (
        <div className="space-y-2">
          <Upload className="w-10 h-10 mx-auto text-muted-foreground" />
          <p className="font-medium text-foreground">Upload a CSV File</p>
          <p className="text-sm text-muted-foreground">
            Drag and drop or click to browse
          </p>
          <input
            type="file"
            accept=".csv"
            className="hidden"
            id="csv-upload"
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (f) handleFileSelect(f);
            }}
          />
          <Button
            variant="outline"
            size="sm"
            onClick={() => document.getElementById("csv-upload")?.click()}
          >
            Browse Files
          </Button>
        </div>
      )}
    </div>
  );
}

export function TransactionsCsvFormatInfo() {
  return (
    <div className="p-3 bg-muted/30 rounded-md">
      <p className="text-xs font-medium text-muted-foreground mb-1">
        Required CSV format (8 columns):
      </p>
      <p className="text-xs text-muted-foreground">
        Date, Merchant, Category, Account, Original Statement, Notes, Amount, Tags
      </p>
      <p className="text-xs text-muted-foreground mt-1">
        Use negative amounts (-58.12) for expenses, positive for income
      </p>
    </div>
  );
}
