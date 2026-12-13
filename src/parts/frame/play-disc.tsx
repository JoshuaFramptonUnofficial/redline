import { cn } from "@/lib/utils";
import { HoverText } from "@/parts/controls";

export interface PlayDiscProps {
  ready: boolean;
  onClick(): void;
  label?: string;
  className?: string;
}

export function PlayDisc({ ready, onClick, label, className }: PlayDiscProps) {
  const text = label ?? (ready ? "Play" : "Start the game from its folder");

  return (
    <HoverText text={text} side="top">
      <button
        type="button"
        aria-label={text}
        // `aria-disabled` instead of `disabled` so hovering still opens the HoverText explanation.
        aria-disabled={!ready}
        onClick={() => {
          if (ready) onClick();
        }}
        className={cn(
          "inline-flex size-14 items-center justify-center rounded-full bg-red transition-colors duration-(--time-state) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text",
          ready
            ? "cursor-pointer hover:bg-red-hover active:bg-red-press"
            : "cursor-default opacity-45",
          className,
        )}
      >
        {/* Shifted 2px right so the triangle looks optically centred inside the disc. */}
        <svg
          width="20"
          height="22"
          viewBox="0 0 20 22"
          aria-hidden="true"
          className="translate-x-0.5 fill-on-red"
        >
          <path d="M0 0.5L20 11L0 21.5Z" />
        </svg>
      </button>
    </HoverText>
  );
}
