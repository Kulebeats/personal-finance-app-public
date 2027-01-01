/**
 * ImportBalanceHistoryModal Component
 *
 * Modal for importing balance history from a CSV file for a single account.
 * CSV Format: Date (YYYY-MM-DD), Amount
 */

import { useState, useCallback, useLayoutEffect, useRef } from "react";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Upload, FileText, AlertCircle, Loader2, X } from "lucide-react";
import { useImportBalanceHistory } from "@/hooks";
import { cn } from "@/lib/utils";
import { BalanceHistoryPreviewTable, BalanceCsvFormatInfo } from "./ImportBalanceHistoryModal/components/BalanceHistoryPreview";
import { isCsvFile, parseBalanceCsv, type BalanceHistoryRow } from "./parseBalanceCsv";

interface ImportBalanceHistoryModalProps {
  accountId: string;
  accountName: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export function ImportBalanceHistoryModal({
  accountId,
  accountName,
  open,
  onOpenChange,
}: ImportBalanceHistoryModalProps) {
  const [file, setFile] = useState<File | null>(null);
  const [parsedData, setParsedData] = useState<BalanceHistoryRow[]>([]);
  const [parseError, setParseError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);

  const importBalanceHistory = useImportBalanceHistory();

  // Each chosen file is a draft; an answer to an earlier one must not touch the file on screen.
  const draftVersion = useRef(0);

  const replaceFile = useCallback((next: File | null) => {
    setFile(next);
    setParseError(null);
    setParsedData([]);
    return ++draftVersion.current;
  }, []);

  // A file belongs to the account and opening it was chosen in.
  useLayoutEffect(() => {
    replaceFile(null);
    return () => { ++draftVersion.current; };
  }, [accountId, open, replaceFile]);

  const handleFileSelect = useCallback(
    (selectedFile: File) => {
      const version = replaceFile(selectedFile);
      const reader = new FileReader();
      reader.onload = (e) => {
        if (version !== draftVersion.current) return;
        try {
          setParsedData(parseBalanceCsv(String(e.target?.result ?? "")));
        } catch (error) {
          setParseError(error instanceof Error ? error.message : "Failed to parse CSV");
        }
      };
      reader.onerror = () => {
        if (version === draftVersion.current) setParseError("Failed to read file");
      };
      reader.readAsText(selectedFile);
    },
    [replaceFile]
  );

  const handleDrop = useCallback(
    (e: React.DragEvent) => {
      e.preventDefault();
      setIsDragging(false);

      const droppedFile = e.dataTransfer.files[0];
      if (isCsvFile(droppedFile)) {
        handleFileSelect(droppedFile);
      } else {
        replaceFile(null);
        setParseError("Please upload a CSV file");
      }
    },
    [handleFileSelect, replaceFile]
  );

  const handleImport = async () => {
    if (parsedData.length === 0) return;

    const version = draftVersion.current;
    try {
      // The server validates dates against the household calendar at submission.
      await importBalanceHistory.mutateAsync({ id: accountId, data: parsedData });
    } catch {
      // The mutation displays the error. Keep the file available for correction or retry.
      return;
    }

    if (version === draftVersion.current) handleClose();
  };

  const handleClose = () => {
    replaceFile(null);
    onOpenChange(false);
  };

  // Get date range preview
  const dateRangePreview = parsedData.length > 0
    ? `${parsedData[0].date} to ${parsedData[parsedData.length - 1].date}`
    : null;

  return (
    <Dialog open={open} onOpenChange={handleClose}>
      <DialogContent className="sm:max-w-[500px]">
        <DialogHeader>
          <DialogTitle>Import Balance History</DialogTitle>
          <DialogDescription>
            Import historical balance data for {accountName}
          </DialogDescription>
        </DialogHeader>

        <div className="space-y-4 py-4">
          {/* File Upload Zone */}
          <div
            className={cn(
              "border-2 border-dashed rounded-lg p-8 text-center transition-colors",
              isDragging
                ? "border-primary bg-primary/5"
                : "border-muted-foreground/25 hover:border-muted-foreground/50",
              file && !parseError && "border-emerald-500 bg-emerald-50"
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
                  {parsedData.length} balance entries found
                </p>
                {dateRangePreview && (
                  <p className="text-xs text-muted-foreground">
                    Date range: {dateRangePreview}
                  </p>
                )}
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
                  id="balance-csv-upload"
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) handleFileSelect(f);
                  }}
                />
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => document.getElementById("balance-csv-upload")?.click()}
                >
                  Browse Files
                </Button>
              </div>
            )}
          </div>

          {/* Parse Error */}
          {parseError && (
            <div className="flex items-start gap-2 p-3 bg-rose-50 border border-rose-200 rounded-md">
              <AlertCircle className="w-5 h-5 text-rose-600 shrink-0 mt-0.5" />
              <div>
                <p className="text-sm font-medium text-rose-800">Error parsing file</p>
                <p className="text-sm text-rose-700">{parseError}</p>
              </div>
            </div>
          )}

          {/* Preview Table */}
          {parsedData.length > 0 && <BalanceHistoryPreviewTable parsedData={parsedData} />}

          {/* CSV Format Info */}
          <BalanceCsvFormatInfo />
        </div>

        <DialogFooter>
          <Button variant="outline" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            onClick={handleImport}
            disabled={parsedData.length === 0 || importBalanceHistory.isPending}
            className="bg-orange-500 hover:bg-orange-600"
          >
            {importBalanceHistory.isPending ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Importing...
              </>
            ) : (
              `Add ${parsedData.length} entries`
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
