import { FlaskConical } from "lucide-react";
import { cn } from "@/lib/utils";
import { HoverText } from "./hover-text";

export const TESTING_PILL_HOVER = "The creator marked this mod as in testing";

export interface TestingPillProps {
  /** Compact high-contrast pill for mod tiles over artwork; default for headers and list rows. */
  compact?: boolean;
  className?: string;
}

export function TestingPill({ compact = false, className }: TestingPillProps) {
  return (
    <HoverText text={TESTING_PILL_HOVER}>
      <span
        aria-label={`Testing: ${TESTING_PILL_HOVER}`}
        className={cn(
          "inline-flex shrink-0 items-center rounded-full border font-medium leading-none select-none",
          compact
            ? "gap-1 border-testing-pill-border bg-testing-pill-bg px-1.5 py-0.5 text-[11px] text-testing-pill-text"
            : "gap-1.5 border-testing-border bg-testing-bg px-2.5 py-1 text-small text-testing-text",
          className,
        )}
      >
        <FlaskConical
          className={compact ? "size-3 shrink-0" : "size-3.5 shrink-0"}
          aria-hidden="true"
        />
        <span>Testing</span>
      </span>
    </HoverText>
  );
}
