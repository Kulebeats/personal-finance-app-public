import { useState } from "react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

interface TransactionDetailNotesProps {
  notes: string | null | undefined;
  onSave: (notes: string) => void;
}

/** Leaving the box saves the note. Until then it shows what is typed; after that, the transaction's own note. */
export function TransactionDetailNotes({ notes, onSave }: TransactionDetailNotesProps) {
  const [draft, setDraft] = useState<string | null>(null);
  const stored = notes ?? "";

  return (
    <div className="space-y-2">
      <Label>Notes</Label>
      <Input
        aria-label="Notes"
        value={draft ?? stored}
        placeholder="Add a note..."
        onChange={(event) => setDraft(event.target.value)}
        onBlur={() => {
          setDraft(null);
          // Only leaving the box is not a change to save.
          if (draft !== null && draft !== stored) onSave(draft);
        }}
      />
    </div>
  );
}
