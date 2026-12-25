import type { ReactNode, RefObject } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

interface PhotoDialogProps {
  open: boolean;
  onClose: () => void;
  title: string;
  /** Read to a screen reader when the window opens. */
  description: string;
  /** Gets focus back when the window closes. */
  openerRef: RefObject<HTMLButtonElement>;
  children: ReactNode;
}

/** The frame of the profile picture and cover photo windows. */
export function PhotoDialog({ open, onClose, title, description, openerRef, children }: PhotoDialogProps) {
  return (
    <Dialog open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose(); }}>
      <DialogContent
        className="block rounded-xl p-0"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          openerRef.current?.focus();
        }}
      >
        <div className="border-b p-4 text-center max-md:py-5">
          <DialogTitle className="text-base">{title}</DialogTitle>
          <DialogDescription className="sr-only">{description}</DialogDescription>
        </div>
        {children}
      </DialogContent>
    </Dialog>
  );
}
