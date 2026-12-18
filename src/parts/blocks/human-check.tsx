import { Check } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/parts/controls";
import {
  HUMAN_CHECK_FRAME_REFERRER_POLICY,
  HUMAN_CHECK_FRAME_SANDBOX,
  HUMAN_CHECK_FRAME_WIDTH,
  HUMAN_CHECK_LINE,
  HUMAN_CHECK_URL,
  humanCheckFailureText,
  humanCheckFrameHeight,
} from "./human-check-logic";
import type { HumanCheckHandle } from "./use-human-check";

export interface HumanCheckProps {
  /** From `useHumanCheck()`: the form keeps it, to read the token and to ask for a new one. */
  check: HumanCheckHandle;
  className?: string;
}

/**
 * The "quick check" that sits by a send button: the Cloudflare Turnstile page of our own in a
 * small frame, a plain line about it, and Retry if the frame could not load. In a plain browser
 * (no real window) no frame is loaded and a small stand-in says the check passed in test mode.
 */
export function HumanCheck({ check, className }: HumanCheckProps) {
  const { state } = check;
  const failed = state.kind === "failed";

  return (
    <section aria-label="Quick check" className={cn("flex flex-col gap-2", className)}>
      <h3 className="text-body font-medium text-text">Quick check</h3>

      {check.standIn ? (
        <p role="status" className="flex items-center gap-2 text-small text-second">
          <Check className="size-4 shrink-0 text-text" aria-hidden="true" />
          Check passed (test mode)
        </p>
      ) : (
        <iframe
          key={check.frameKey}
          ref={check.frameRef}
          title="Quick check"
          src={HUMAN_CHECK_URL}
          sandbox={HUMAN_CHECK_FRAME_SANDBOX}
          referrerPolicy={HUMAN_CHECK_FRAME_REFERRER_POLICY}
          scrolling="no"
          hidden={failed}
          style={{
            width: HUMAN_CHECK_FRAME_WIDTH,
            height: humanCheckFrameHeight(state),
            colorScheme: "dark",
          }}
          className="max-w-full border-0 bg-transparent"
        />
      )}

      {failed && (
        <div role="status" className="flex flex-wrap items-center gap-3">
          <p className="max-w-[60ch] text-small text-text">{humanCheckFailureText(state)}</p>
          <Button type="button" variant="plain" onClick={check.retry}>
            Retry
          </Button>
        </div>
      )}

      <p className="text-small text-second">{HUMAN_CHECK_LINE}</p>
    </section>
  );
}
