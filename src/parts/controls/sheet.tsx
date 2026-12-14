import type { ReactNode } from "react";
import { X } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { IconButton } from "./icon-button";

export interface SheetProps {
  title: string;
  open: boolean;
  onClose: () => void;
  children: ReactNode;
  footer?: ReactNode;
}

export function Sheet({ title, open, onClose, children, footer }: SheetProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="glass flex h-(--sheet-height) max-h-[calc(100vh-64px)] w-(--sheet-width) max-w-[calc(100vw-64px)] flex-col gap-0 overflow-hidden rounded-2xl border border-line bg-glass-sheet p-0 text-text shadow-2xl ring-0 duration-(--time-move) ease-(--ease-out) sm:max-w-[calc(100vw-64px)] data-open:[--tw-enter-scale:1] data-open:slide-in-from-bottom-4 data-closed:[--tw-exit-scale:1] data-closed:slide-out-to-bottom-4"
      >
        <DialogTitle className="sr-only">{title}</DialogTitle>
        <div className="absolute top-4 right-4 z-10">
          <IconButton icon={X} label="Close" onClick={onClose} />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-line px-6 py-4">
            {footer}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}
