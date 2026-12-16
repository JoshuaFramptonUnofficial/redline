import type { ReactNode } from "react";
import { TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/parts/controls";

export interface NoticeBarAction {
  label: string;
  onClick: () => void;
  disabled?: boolean;
}

export interface NoticeBarProps {
  /** The sentence. */
  children: ReactNode;
  /** A smaller line under it (a list of names, for instance). */
  detail?: ReactNode;
  /** `warning` has the amber triangle; `plain` is the same bar with no icon. */
  tone?: "warning" | "plain";
  /** `alert` for a problem, `status` for something that only informs. */
  role?: "alert" | "status";
  /** One plain button at the right ("Retry", "Install missing parts"). */
  action?: NoticeBarAction;
  /** Anything else for the right-hand side, such as a dismiss button. */
  trailing?: ReactNode;
  className?: string;
}

/**
 * The raised, bordered bar a page uses for a warning: "Retry" after a failed install, a profile
 * problem, a pack with missing parts. One look everywhere; the screens only choose the words and
 * the one button.
 */
export function NoticeBar({
  children,
  detail,
  tone = "warning",
  role = "alert",
  action,
  trailing,
  className,
}: NoticeBarProps) {
  return (
    <div
      role={role}
      className={cn(
        "flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised px-4 py-3",
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5 text-body text-text">
        {tone === "warning" && (
          <TriangleAlert
            className="mt-0.5 size-4 shrink-0 text-amber"
            aria-hidden="true"
          />
        )}
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span>{children}</span>
          {detail && <span className="text-small text-second">{detail}</span>}
        </div>
      </div>
      {(action || trailing) && (
        <div className="flex shrink-0 items-center gap-2">
          {action && (
            <Button variant="plain" onClick={action.onClick} disabled={action.disabled}>
              {action.label}
            </Button>
          )}
          {trailing}
        </div>
      )}
    </div>
  );
}
