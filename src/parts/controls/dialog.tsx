import type { ReactNode } from "react";
import { X } from "lucide-react";
import {
  Dialog as KitDialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { IconButton } from "./icon-button";

export interface DialogProps {
  title: string;
  description?: string;
  open: boolean;
  onClose: () => void;
  showCloseButton?: boolean;
  className?: string;
  children: ReactNode;
}

export function Dialog({
  title,
  description,
  open,
  onClose,
  showCloseButton = true,
  className,
  children,
}: DialogProps) {
  return (
    <KitDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className={cn(
          "glass flex max-h-[calc(100vh-64px)] w-[480px] max-w-[calc(100vw-48px)] flex-col gap-0 overflow-hidden rounded-2xl border border-line bg-glass-sheet p-0 text-text shadow-2xl ring-0 duration-(--time-move) ease-(--ease-out) sm:max-w-[480px]",
          className,
        )}
      >
        <div className="h-[3px] w-full shrink-0 bg-red" aria-hidden="true" />
        {showCloseButton ? (
          <div className="absolute top-4 right-4 z-10">
            <IconButton icon={X} label="Close" onClick={onClose} />
          </div>
        ) : null}
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-6">
          <div className={cn("flex flex-col gap-1.5", showCloseButton && "pr-8")}>
            <DialogTitle className="headline text-section leading-tight font-bold text-text">
              {title}
            </DialogTitle>
            {description ? (
              <DialogDescription className="text-small leading-relaxed text-second">
                {description}
              </DialogDescription>
            ) : null}
          </div>
          {children}
        </div>
      </DialogContent>
    </KitDialog>
  );
}
