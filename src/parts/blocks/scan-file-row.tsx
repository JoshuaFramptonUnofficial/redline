import { useState } from "react";
import { ShieldCheck, TriangleAlert } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import type { ScanFileResult } from "@/bridge/types";
import { Button } from "@/parts/controls";
import { cn } from "@/lib/utils";

export interface ScanFileRowProps {
  /** Runs the scan: the picker opens in Rust and nothing is installed or removed (F13). */
  onScan: () => Promise<ScanFileResult>;
}

/** `clean` is the scanned shield's green, `caution` the warning's amber, `off` is Second. */
export type ScanFileTone = "clean" | "caution" | "off";

export interface ScanFileMessage {
  tone: ScanFileTone;
  text: string;
}

/** What the row says about one scan. Nothing when the picker was closed. */
export function formatScanFileResult(result: ScanFileResult): ScanFileMessage | null {
  switch (result.outcome) {
    case "cancelled":
      return null;
    case "clean":
      return { tone: "clean", text: `Defender found nothing known in ${result.fileName}.` };
    case "threat":
      return {
        tone: "caution",
        text: `Defender found something known in ${result.fileName}. Nothing was changed.`,
      };
    case "unavailable":
      return {
        tone: "off",
        text: `Couldn't scan ${result.fileName}. ${result.reason}`,
      };
  }
}

const TONE_ICON: Record<ScanFileTone, LucideIcon> = {
  clean: ShieldCheck,
  caution: TriangleAlert,
  off: TriangleAlert,
};

const TONE_CLASS: Record<ScanFileTone, string> = {
  clean: "text-green",
  caution: "text-amber",
  off: "text-second",
};

/** The Settings row that scans one file the player picks (the admin portal's "Scan on this PC"). */
export function ScanFileRow({ onScan }: ScanFileRowProps) {
  const [scanning, setScanning] = useState(false);
  const [message, setMessage] = useState<ScanFileMessage | null>(null);

  async function run(): Promise<void> {
    setScanning(true);
    try {
      setMessage(formatScanFileResult(await onScan()));
    } catch {
      setMessage({ tone: "off", text: "The scan could not start." });
    } finally {
      setScanning(false);
    }
  }

  const MessageIcon = message ? TONE_ICON[message.tone] : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-4">
      <div className="flex min-w-0 flex-col gap-0.5">
        <span className="text-body text-text">Scan a file</span>
        <span className="text-small text-second">
          Check any .wotwmod or .zip with Windows Defender. Nothing is installed or removed.
        </span>
        {message && MessageIcon && (
          <span
            role="status"
            className={cn("flex items-start gap-1.5 text-small", TONE_CLASS[message.tone])}
          >
            <MessageIcon className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
            <span className="break-words">{message.text}</span>
          </span>
        )}
      </div>
      <Button
        variant="plain"
        icon={ShieldCheck}
        disabled={scanning}
        onClick={() => void run()}
      >
        {scanning ? "Scanning…" : "Scan a file…"}
      </Button>
    </div>
  );
}
