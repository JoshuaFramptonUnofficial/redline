import { CircleAlert, Info, OctagonAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { StatusLevel } from "@/catalogue/types";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Button } from "@/parts/controls/button";
import type { FrameNotice } from "./notice";

export interface NoticesDialogProps {
  open: boolean;
  notices: readonly FrameNotice[];
  onClose: () => void;
  onDismiss: (id: string) => void;
}

const LEVEL_LABEL: Record<StatusLevel, string> = {
  info: "Info",
  warning: "Warning",
  critical: "Important",
};

const LEVEL_ICON: Record<StatusLevel, LucideIcon> = {
  info: Info,
  warning: CircleAlert,
  critical: OctagonAlert,
};

const LEVEL_TEXT: Record<StatusLevel, string> = {
  info: "text-second",
  warning: "text-amber",
  critical: "text-red",
};

/** "Until 14 Dec 2026, 18:00" in the player's own time zone; nothing when open-ended. */
export function formatNoticeExpiry(until: string | null | undefined): string | null {
  if (!until) return null;
  const ms = Date.parse(until);
  if (Number.isNaN(ms)) return null;
  const date = new Date(ms).toLocaleString(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
  return `Until ${date}`;
}

/** Every active notice in full, opened from the title bar's notice pill. */
export function NoticesDialog({ open, notices, onClose, onDismiss }: NoticesDialogProps) {
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100vh-96px)] w-[480px] max-w-[calc(100vw-64px)] flex-col gap-4 rounded-2xl border border-line bg-card p-6 text-text shadow-none ring-0 duration-(--time-move) ease-(--ease-out) sm:max-w-[480px]"
      >
        <DialogTitle className="headline font-bold text-text">
          <span className="text-section leading-tight">Notices</span>
        </DialogTitle>
        <DialogDescription className="sr-only">
          Messages from the Redline team and from this launcher.
        </DialogDescription>
        {notices.length === 0 ? (
          <p className="text-body text-second">Nothing needs your attention.</p>
        ) : (
          <ul className="flex min-h-0 flex-col gap-3 overflow-y-auto">
            {notices.map((notice) => {
              const Icon = LEVEL_ICON[notice.level];
              const expiry = formatNoticeExpiry(notice.until);
              return (
                <li
                  key={notice.id}
                  className="flex flex-col gap-2 rounded-lg border border-line bg-raised p-4"
                >
                  <div className="flex items-center gap-2">
                    <Icon
                      className={cn("size-4 shrink-0", LEVEL_TEXT[notice.level])}
                      aria-hidden="true"
                    />
                    <span className={cn("text-small font-medium", LEVEL_TEXT[notice.level])}>
                      {LEVEL_LABEL[notice.level]}
                    </span>
                    {expiry ? <span className="ml-auto text-small text-second">{expiry}</span> : null}
                  </div>
                  <p className="text-body break-words text-text">{notice.message}</p>
                  {notice.action || notice.dismissible ? (
                    <div className="flex flex-wrap items-center justify-end gap-2">
                      {notice.dismissible ? (
                        <Button variant="plain" onClick={() => onDismiss(notice.id)}>
                          Dismiss
                        </Button>
                      ) : null}
                      {notice.action ? (
                        <Button
                          variant="primary"
                          onClick={() => {
                            onClose();
                            notice.action?.onClick();
                          }}
                        >
                          {notice.action.label}
                        </Button>
                      ) : null}
                    </div>
                  ) : null}
                </li>
              );
            })}
          </ul>
        )}
        <div className="flex justify-end">
          <Button variant="plain" onClick={onClose}>
            Close
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
