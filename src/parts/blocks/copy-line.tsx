import { useEffect, useState } from "react";
import { Check, Copy, FolderOpen } from "lucide-react";
import { copyTextToClipboard } from "@/lib/clipboard";
import { Button } from "@/parts/controls";

export interface CopyLineProps {
  /** What the line is, in a few words ("Game folder"). */
  label: string;
  /** The text shown and copied. Empty or null shows `emptyText` and no buttons. */
  value: string | null;
  emptyText?: string;
  /** Adds an Open button when given. */
  onOpen?: () => void;
}

/** A small label over a line of text that can be copied, and opened when it is a folder. */
export function CopyLine({ label, value, emptyText = "Not found yet", onOpen }: CopyLineProps) {
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const text = value && value.length > 0 ? value : null;

  return (
    <div className="flex flex-col gap-1">
      <span className="text-small text-second">{label}</span>
      <div className="flex flex-wrap items-start gap-2">
        <span
          className={`min-w-0 flex-1 text-body break-all ${text ? "text-text" : "text-second"}`}
        >
          {text ?? emptyText}
        </span>
        {text ? (
          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="plain"
              icon={copied ? Check : Copy}
              aria-label={`Copy ${label}`}
              onClick={() => void copyTextToClipboard(text).then((ok) => setCopied(ok))}
            >
              {copied ? "Copied" : "Copy"}
            </Button>
            {onOpen ? (
              <Button
                variant="plain"
                icon={FolderOpen}
                aria-label={`Open ${label}`}
                onClick={onOpen}
              >
                Open
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}
