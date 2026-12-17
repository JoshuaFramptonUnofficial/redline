import type { ReactNode } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Button } from "./button";

export interface ConfirmSecondaryAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface ConfirmProps {
  title: string;
  open: boolean;
  confirmLabel: string;
  cancelLabel: string;
  onConfirm: () => void;
  onCancel: () => void;
  confirmDisabled?: boolean;
  /** Optional interactive content (such as a TickBox) rendered outside the text description. */
  extra?: ReactNode;
  /** Optional second action button rendered beside Cancel and Confirm. */
  secondaryAction?: ConfirmSecondaryAction;
  /** False makes a gate the player cannot dismiss: no Cancel button, and Escape does nothing. */
  dismissible?: boolean;
  children?: ReactNode;
}

export function Confirm({
  title,
  open,
  confirmLabel,
  cancelLabel,
  onConfirm,
  onCancel,
  confirmDisabled = false,
  extra,
  secondaryAction,
  dismissible = true,
  children,
}: ConfirmProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && dismissible) onCancel();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className={cn(
          "flex max-h-[calc(100vh-64px)] max-w-[calc(100vw-64px)] flex-col overflow-y-auto gap-4 rounded-2xl border border-line bg-card p-6 text-text shadow-none ring-0 duration-(--time-move) ease-(--ease-out)",
          secondaryAction ? "w-[440px] sm:max-w-[440px]" : "w-[360px] sm:max-w-[360px]",
        )}
      >
        <DialogTitle className="headline font-bold text-text">
          <span className="text-section leading-tight">{title}</span>
        </DialogTitle>
        {children && (
          <DialogDescription className="text-text">
            <span className="text-body">{children}</span>
          </DialogDescription>
        )}
        {extra ? <div className="flex flex-col gap-3">{extra}</div> : null}
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          {dismissible ? (
            <Button variant="plain" onClick={onCancel}>
              {cancelLabel}
            </Button>
          ) : null}
          {secondaryAction ? (
            <Button
              variant="plain"
              onClick={secondaryAction.onClick}
              disabled={secondaryAction.disabled}
            >
              {secondaryAction.label}
            </Button>
          ) : null}
          <Button variant="primary" onClick={onConfirm} disabled={confirmDisabled}>
            {confirmLabel}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
