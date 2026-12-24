import { AlertTriangle, Loader2 } from "lucide-react";
import { Button } from "@/parts/controls";

export interface UpdateInstallingScreenProps {
  open: boolean;
  version: string;
  error?: string | null;
  onDismissError?: () => void;
}

/**
 * Full-window Discord-style loading overlay shown while Redline hands off to the silent
 * installer and reopens automatically. Falls back to a clear error panel with a dismiss
 * button if launching the installer fails.
 */
export function UpdateInstallingScreen({
  open,
  version,
  error = null,
  onDismissError,
}: UpdateInstallingScreenProps) {
  if (!open) return null;

  const trimmedError = error?.trim() ?? "";
  const hasError = trimmedError.length > 0;

  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy={!hasError}
      className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-window/95 px-6 text-text backdrop-blur-md"
    >
      <div className="motion-panel-in flex w-full max-w-[400px] flex-col items-center gap-6 rounded-2xl border border-line bg-card p-8 text-center shadow-2xl">
        <div className="h-[3px] w-14 rounded-full bg-red" aria-hidden="true" />

        {hasError ? (
          <>
            <div
              className="flex size-14 items-center justify-center rounded-2xl border border-line bg-raised text-amber"
              aria-hidden="true"
            >
              <AlertTriangle className="size-7" />
            </div>
            <div className="flex flex-col gap-2">
              <h2 className="headline text-section leading-tight text-text">
                Could not start update
              </h2>
              <p className="text-body text-second">{trimmedError}</p>
            </div>
            {onDismissError && (
              <Button variant="plain" onClick={onDismissError}>
                Back to Redline
              </Button>
            )}
          </>
        ) : (
          <>
            <div className="relative flex size-16 items-center justify-center" aria-hidden="true">
              <span className="absolute inset-0 rounded-full border-2 border-line" />
              <span className="absolute inset-0 animate-spin rounded-full border-2 border-transparent border-t-red" />
              <Loader2 className="size-6 animate-spin text-red" />
            </div>
            <div className="flex flex-col gap-2">
              <h2 className="headline text-section leading-tight text-text">
                Installing Redline {version}
              </h2>
              <p className="text-small leading-relaxed text-second">
                Updating in the background — Redline will reopen automatically.
              </p>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
