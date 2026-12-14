import { TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { HoverText } from "@/parts/controls";

export interface PlayDiscProps {
  ready: boolean;
  running?: boolean;
  stopping?: boolean;
  stopFailed?: boolean;
  warning?: boolean;
  warningLabel?: string;
  onClick(): void;
  onStop?(): void;
  label?: string;
  className?: string;
}

export function PlayDisc({
  ready,
  running = false,
  stopping = false,
  stopFailed = false,
  warning = false,
  warningLabel,
  onClick,
  onStop,
  label,
  className,
}: PlayDiscProps) {
  const showStop = running;
  const interactive = showStop ? !stopping : ready;
  const showWarning = !showStop && ready && warning;

  const text = showStop
    ? stopping
      ? "Closing the game..."
      : stopFailed
        ? "Game didn't close on its own."
        : "Stop the game"
    : (label ??
      (ready
        ? showWarning
          ? (warningLabel ?? "Play (an enabled mod is marked not working)")
          : "Play"
        : "Start the game from its folder"));

  const dimmed = showStop ? stopping || stopFailed : !ready;

  return (
    <HoverText text={text} side="top">
      <button
        type="button"
        aria-label={text}
        // `aria-disabled` instead of `disabled` so hovering still opens the HoverText explanation.
        aria-disabled={!interactive}
        onClick={() => {
          if (!interactive) return;
          if (showStop) {
            (onStop ?? onClick)();
          } else {
            onClick();
          }
        }}
        className={cn(
          "relative inline-flex size-14 items-center justify-center rounded-full bg-red transition-[background-color,opacity,transform] duration-(--time-state) ease-(--ease-out) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text",
          interactive
            ? "cursor-pointer hover:bg-red-hover active:scale-95 active:bg-red-press"
            : "cursor-default",
          dimmed && "opacity-45",
          className,
        )}
      >
        {showStop ? (
          <svg
            width="18"
            height="18"
            viewBox="0 0 18 18"
            aria-hidden="true"
            className="fill-on-red"
          >
            <rect x="1.5" y="1.5" width="15" height="15" rx="2" />
          </svg>
        ) : (
          /* Shifted 2px right so the triangle looks optically centred inside the disc. */
          <svg
            width="20"
            height="22"
            viewBox="0 0 20 22"
            aria-hidden="true"
            className="translate-x-0.5 fill-on-red"
          >
            <path d="M0 0.5L20 11L0 21.5Z" />
          </svg>
        )}

        {showWarning ? (
          <span
            aria-hidden="true"
            className="pointer-events-none absolute -top-0.5 -right-0.5 inline-flex size-5 items-center justify-center rounded-full border border-amber bg-card text-amber"
          >
            <TriangleAlert className="size-3" />
          </span>
        ) : null}
      </button>
    </HoverText>
  );
}
