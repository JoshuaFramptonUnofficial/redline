import type { ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "./button";

export interface ConfirmProps {
  title: string;
  open: boolean;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  children?: ReactNode;
}

export function Confirm({
  title,
  open,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  children,
}: ConfirmProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex w-[360px] max-w-[calc(100vw-64px)] flex-col gap-4 rounded-2xl border border-line bg-card p-6 text-text shadow-none ring-0 duration-(--time-state) ease-out sm:max-w-[360px]"
      >
        <DialogTitle className="headline font-bold text-text">
          <span className="text-section leading-tight">{title}</span>
        </DialogTitle>
        {children && (
          <DialogDescription className="text-text">
            <span className="text-body">{children}</span>
          </DialogDescription>
        )}
        <div className="mt-2 flex items-center justify-end gap-2">
          <Button variant="plain" onClick={onCancel}>
            {cancelLabel}
          </Button>
          <Button variant="primary" onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
