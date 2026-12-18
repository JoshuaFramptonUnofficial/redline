import { useState } from "react";
import { Send, TriangleAlert } from "lucide-react";
import type { SendQueuedResult } from "@/bridge/types";
import { Button } from "@/parts/controls";
import { HumanCheck } from "./human-check";
import { humanCheckGate, humanCheckRefusedNotice } from "./human-check-logic";
import { useHumanCheck } from "./use-human-check";

export interface VerifyAndSendProps {
  /** True in a plain browser with no real window: the check passes without loading a frame. */
  standIn: boolean;
  /** Sends the one queued item with a fresh token. */
  onSend: (token: string) => Promise<SendQueuedResult>;
  onClose: () => void;
  /** Words for the notices. */
  noun?: "report" | "request";
}

type Notice = { title: string; detail: string };

/** "Try again in about 2 minutes", from the server's seconds. */
function waitLine(seconds: number | null): string {
  if (seconds === null || seconds <= 0) return "Try again a little later.";
  if (seconds < 90) return `Try again in about ${seconds} seconds.`;
  return `Try again in about ${Math.ceil(seconds / 60)} minutes.`;
}

/**
 * The panel inside a queued item that needs the human check: the quick check, a Send button and
 * the plain reason when a send does not go through. A token works once, so a new one is asked
 * for after every attempt. It sends nothing until the check has passed.
 */
export function VerifyAndSend({ standIn, onSend, onClose, noun = "report" }: VerifyAndSendProps) {
  const check = useHumanCheck({ standIn });
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<Notice | null>(null);

  async function send() {
    if (busy) return;
    const gate = humanCheckGate(check.state, false);
    if (gate.action === "blocked") {
      setNotice({ title: gate.title, detail: gate.detail });
      return;
    }
    // Without `allowWithoutToken` the gate always brings a token; this only narrows the type.
    if (gate.token === null) return;
    setNotice(null);
    setBusy(true);
    try {
      const result = await onSend(gate.token);
      if (result.outcome === "needsVerification") {
        setNotice(humanCheckRefusedNotice(check.state, "message"));
      } else if (result.outcome === "rateLimited") {
        setNotice({
          title: "Too many requests",
          detail: `${result.message ?? "The server asked Redline to slow down."} ${waitLine(result.retryAfterSecs)}`,
        });
      } else if (result.outcome === "unreachable") {
        setNotice({
          title: "Could not reach the server",
          detail: result.message ?? `Your ${noun} is still saved and will send later.`,
        });
      } else if (result.outcome === "failed") {
        setNotice({
          title: `Could not send the ${noun}`,
          detail: result.message ?? `Your ${noun} is still saved.`,
        });
      }
      // "sent": the item leaves the list, and this panel with it.
    } catch {
      setNotice({
        title: `Could not send the ${noun}`,
        detail: `Something went wrong while sending. Your ${noun} is still saved.`,
      });
    } finally {
      check.resetToken();
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-col gap-3 rounded-lg border border-line bg-card px-3 py-3">
      <HumanCheck check={check} />

      {notice && (
        <div
          role="alert"
          className="flex items-start gap-2 rounded-lg border border-line bg-raised px-3 py-2 text-small"
        >
          <TriangleAlert className="mt-0.5 size-4 shrink-0 text-amber" aria-hidden="true" />
          <div className="flex flex-col gap-0.5">
            <span className="font-medium text-text">{notice.title}</span>
            <span className="whitespace-pre-wrap break-words text-second">{notice.detail}</span>
          </div>
        </div>
      )}

      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button type="button" variant="plain" onClick={onClose} disabled={busy}>
          Close
        </Button>
        <Button type="button" variant="primary" icon={Send} onClick={() => void send()} disabled={busy}>
          {busy ? "Sending" : "Send"}
        </Button>
      </div>
    </div>
  );
}
