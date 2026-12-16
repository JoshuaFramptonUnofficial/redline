import type { CSSProperties } from "react";
import { Heart, Lock, RefreshCw, ShieldCheck, TriangleAlert } from "lucide-react";
import { cn } from "@/lib/utils";
import { HoverText } from "@/parts/controls";
import { TILE_HOVER, type TileMark, type TilePicture } from "./tile-state";

const TAPE_NORMAL: CSSProperties = {
  backgroundImage: "repeating-linear-gradient(45deg, var(--amber) 0 12px, black 12px 24px)",
};

const TAPE_COMPACT: CSSProperties = {
  backgroundImage: "repeating-linear-gradient(45deg, var(--amber) 0 5px, black 5px 10px)",
};

export function pictureFilterClass(picture: TilePicture): string {
  switch (picture) {
    case "dimmed":
      return "off-picture";
    case "grey":
      return "grayscale brightness-50";
    case "full":
      return "";
  }
}

export function clampPercent(value: number | null): number {
  return Math.max(0, Math.min(100, Math.round(value ?? 0)));
}

export function CautionTape({ compact = false }: { compact?: boolean }) {
  return (
    <span
      aria-hidden="true"
      style={compact ? TAPE_COMPACT : TAPE_NORMAL}
      className={cn(
        "pointer-events-none absolute inset-x-0 h-[20%] opacity-40",
        compact ? "top-[72%]" : "top-[75%]",
      )}
    />
  );
}

export function UpdateChip({
  onUpdate,
  className,
}: {
  onUpdate?: () => void;
  className?: string;
}) {
  if (onUpdate) {
    return (
      <HoverText text={TILE_HOVER.updateButton}>
        <button
          type="button"
          onClick={onUpdate}
          aria-label={TILE_HOVER.updateButton}
          className={cn(
            "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full bg-window/70 text-text transition-colors duration-(--time-state) hover:bg-raised-hover outline-none focus-visible:ring-2 focus-visible:ring-ring",
            className,
          )}
        >
          <RefreshCw className="size-[14px]" aria-hidden="true" />
        </button>
      </HoverText>
    );
  }

  return (
    <HoverText text={TILE_HOVER.update}>
      <span
        aria-label={TILE_HOVER.update}
        className={cn(
          "inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-window/70 text-text",
          className,
        )}
      >
        <RefreshCw className="size-[14px]" aria-hidden="true" />
      </span>
    </HoverText>
  );
}

export function TileMarkIcon({
  mark,
  onUpdate,
}: {
  mark: TileMark;
  onUpdate?: () => void;
}) {
  switch (mark) {
    case "shield":
      return (
        <HoverText text={TILE_HOVER.shield}>
          <span
            aria-label={TILE_HOVER.shield}
            className="inline-flex size-4 shrink-0 items-center justify-center text-green"
          >
            <ShieldCheck className="size-4" aria-hidden="true" />
          </span>
        </HoverText>
      );
    case "update":
      return <UpdateChip onUpdate={onUpdate} />;
    // One amber triangle for every warning; only the words on hover differ.
    case "warning":
    case "missing":
    case "unsafe":
      return (
        <HoverText text={TILE_HOVER[mark]}>
          <span
            aria-label={TILE_HOVER[mark]}
            className="inline-flex size-4 shrink-0 items-center justify-center text-amber"
          >
            <TriangleAlert className="size-4" aria-hidden="true" />
          </span>
        </HoverText>
      );
    case "lock":
      return (
        <HoverText text={TILE_HOVER.lock}>
          <span
            aria-label={TILE_HOVER.lock}
            className="inline-flex size-4 shrink-0 items-center justify-center text-text"
          >
            <Lock className="size-4" aria-hidden="true" />
          </span>
        </HoverText>
      );
  }
}

export function HeartButton({
  favourite,
  onFavourite,
  className,
}: {
  favourite: boolean;
  onFavourite: (favourite: boolean) => void;
  className?: string;
}) {
  const label = favourite ? TILE_HOVER.favourited : TILE_HOVER.favourite;
  return (
    <HoverText text={label}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={favourite}
        onClick={() => onFavourite(!favourite)}
        className={cn(
          "inline-flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-full text-text transition-colors duration-(--time-state) hover:bg-hover outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <Heart className={cn("size-4", favourite && "fill-current")} aria-hidden="true" />
      </button>
    </HoverText>
  );
}

export function StripLock() {
  return (
    <HoverText text={TILE_HOVER.gameRunning}>
      <span
        aria-label={TILE_HOVER.gameRunning}
        className="inline-flex size-4 shrink-0 items-center justify-center text-second"
      >
        <Lock className="size-4" aria-hidden="true" />
      </span>
    </HoverText>
  );
}
