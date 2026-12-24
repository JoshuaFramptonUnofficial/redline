import { useEffect } from "react";
import { Download, RotateCw, ShieldAlert, X } from "lucide-react";
import { Button, IconButton } from "@/parts/controls";

export interface UpdatePromptProps {
  open: boolean;
  version: string;
  notes: string;
  required?: boolean;
  onRestartAndInstall: () => void;
  onSkip: () => void;
  onClose: () => void;
}

function EscapeKeyListener({ active, onEscape }: { active: boolean; onEscape: () => void }) {
  useEffect(() => {
    if (!active) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onEscape();
      }
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [active, onEscape]);

  return null;
}

/**
 * Discord-style modal announcing a downloaded, verified Redline update ready to install.
 * Optional updates can be skipped permanently or dismissed for this session via X / Escape / backdrop;
 * required security updates hide Skip and X and block dismissal.
 */
export function UpdatePrompt({
  open,
  version,
  notes,
  required = false,
  onRestartAndInstall,
  onSkip,
  onClose,
}: UpdatePromptProps) {
  if (!open) return null;

  const trimmedNotes = notes.trim();
  const title = required ? "Redline update required" : `Redline ${version} is ready`;
  const subtitle = required
    ? `Redline ${version} includes a required security update and must be installed before continuing.`
    : "Downloaded and verified in the background.";

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-dim p-4"
      onClick={(event) => {
        if (!required && event.target === event.currentTarget) {
          onClose();
        }
      }}
    >
      <EscapeKeyListener active={!required} onEscape={onClose} />

      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="redline-update-prompt-title"
        aria-describedby="redline-update-prompt-desc"
        className="glass motion-panel-in relative flex max-h-[calc(100vh-64px)] w-full max-w-[460px] flex-col overflow-hidden rounded-2xl border border-line bg-glass-sheet text-text shadow-2xl"
      >
        <div className="h-[3px] w-full shrink-0 bg-red" aria-hidden="true" />

        {!required && (
          <div className="absolute top-4 right-4 z-10">
            <IconButton icon={X} label="Close" onClick={onClose} />
          </div>
        )}

        <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-6">
          <div className="flex items-start gap-3.5 pr-8">
            <span
              className={`flex size-11 shrink-0 items-center justify-center rounded-xl border border-line bg-raised ${
                required ? "text-amber" : "text-red"
              }`}
              aria-hidden="true"
            >
              {required ? <ShieldAlert className="size-5" /> : <Download className="size-5" />}
            </span>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <h2
                id="redline-update-prompt-title"
                className="headline text-section leading-tight text-text"
              >
                {title}
              </h2>
              <p id="redline-update-prompt-desc" className="text-small text-second">
                {subtitle}
              </p>
            </div>
          </div>

          {trimmedNotes ? (
            <div className="flex flex-col gap-1.5">
              <span className="headline text-label tracking-label text-second">What&apos;s new</span>
              <div className="max-h-48 overflow-y-auto rounded-xl border border-line bg-raised/70 px-4 py-3 text-small leading-relaxed whitespace-pre-line text-text">
                {trimmedNotes}
              </div>
            </div>
          ) : null}

          <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
            {!required && (
              <Button variant="plain" onClick={onSkip}>
                Skip
              </Button>
            )}
            <Button variant="primary" icon={RotateCw} onClick={onRestartAndInstall}>
              Restart and install
            </Button>
          </div>
        </div>
      </div>
    </div>
  );
}
