import { Pause, Play } from "lucide-react";
import { listingLabels } from "@/catalogue/labels";
import { cn } from "@/lib/utils";
import { ListingLabelPills, ProgressRing, Switch } from "@/parts/controls";
import {
  CautionTape,
  clampPercent,
  HeartButton,
  pictureFilterClass,
  StripLock,
  TileMarkIcon,
  UpdateChip,
} from "./tile-chrome";
import { resolveTile, tileLabel, type TileState } from "./tile-state";

export interface TileProps {
  title: string;
  creator: string;
  picture: string;
  version?: string;
  testing?: boolean;
  labels?: readonly string[];
  state: TileState;
  size?: "normal" | "small";
  onOpen(): void;
  onToggle?: (on: boolean) => void;
  onUpdate?: () => void;
  onFavourite?: (favourite: boolean) => void;
  pausedPercent?: number | null;
  onResume?: () => void;
  className?: string;
}

export function Tile({
  title,
  creator,
  picture,
  version,
  testing = false,
  labels,
  state,
  size = "normal",
  onOpen,
  onToggle,
  onUpdate,
  onFavourite,
  pausedPercent = null,
  onResume,
  className,
}: TileProps) {
  const look = resolveTile(state);
  const label = tileLabel(state, title, creator, version);
  const hasUpdate = look.marks.includes("update");
  // Normal tiles show the update mark once at the bottom right; small tiles have no strip,
  // so every mark sits at the top right.
  const topMarks = size === "small" ? look.marks : look.marks.filter((mark) => mark !== "update");
  const hasVersion = look.showVersion && Boolean(version);
  const hasStrip = size === "normal" && (look.strip !== "none" || hasVersion || hasUpdate);
  const showHeart = Boolean(onFavourite) && (size === "normal" || state.favourite);
  const percent = clampPercent(state.installing);
  const activeLabels = listingLabels({
    labels: labels ? [...labels] : undefined,
    testing,
  });

  return (
    <article
      className={cn(
        "group relative isolate aspect-video overflow-hidden rounded-2xl bg-card select-none has-[[data-tile-open]:focus-visible]:outline-2 has-[[data-tile-open]:focus-visible]:outline-offset-2 has-[[data-tile-open]:focus-visible]:outline-ring",
        className,
      )}
    >
      <img
        src={picture}
        alt=""
        draggable={false}
        className={cn(
          "pointer-events-none absolute inset-0 size-full object-cover transition-[filter] duration-(--time-state)",
          pictureFilterClass(look.picture),
        )}
      />

      {look.tape && <CautionTape />}

      {size === "normal" && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-0 top-0 h-1/4 bg-linear-to-b from-black/75 to-transparent"
        />
      )}

      <button
        type="button"
        data-tile-open=""
        onClick={onOpen}
        aria-label={label}
        className="absolute inset-0 z-0 cursor-pointer rounded-2xl outline-none"
      />

      {look.progress && (
        <div className="pointer-events-none absolute inset-0 z-10 flex flex-col items-center justify-center gap-1">
          <ProgressRing
            value={percent}
            size={size === "small" ? 28 : undefined}
            label={`Installing ${percent}%`}
          />
          <span className="numeral text-body text-white">{percent}%</span>
        </div>
      )}

      {!look.progress && pausedPercent !== null && (
        <div className="pointer-events-auto absolute inset-0 z-10 flex items-center justify-center bg-black/45">
          {onResume ? (
            <button
              type="button"
              onClick={onResume}
              aria-label={`Resume ${title} (${clampPercent(pausedPercent)}%)`}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-white/25 bg-window/85 px-3 py-1.5 text-small font-medium text-white backdrop-blur-sm transition-colors hover:bg-red focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Play className="size-3.5 fill-current" aria-hidden="true" />
              <span className="numeral">Paused · {clampPercent(pausedPercent)}%</span>
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-white/25 bg-window/85 px-3 py-1.5 text-small font-medium text-white">
              <Pause className="size-3.5" aria-hidden="true" />
              <span className="numeral">Paused · {clampPercent(pausedPercent)}%</span>
            </span>
          )}
        </div>
      )}

      {size === "normal" ? (
        <div className="pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start justify-between gap-2 px-3 pt-2">
          <div className="min-w-0 flex-1">
            <div className="truncate text-body leading-[18px] font-semibold text-white">
              {title}
            </div>
            <div className="truncate text-small leading-[14px] text-white/75">{creator}</div>
          </div>

          {(topMarks.length > 0 || showHeart) && (
            <div className="pointer-events-auto flex shrink-0 items-center">
              {topMarks.length > 0 && (
                <div className="flex items-center gap-2">
                  {topMarks.map((mark) => (
                    <TileMarkIcon key={mark} mark={mark} />
                  ))}
                </div>
              )}

              {showHeart && onFavourite && (
                <span
                  className={cn(
                    "inline-flex shrink-0 items-center justify-center transition-[width,margin,opacity] duration-(--time-state)",
                    state.favourite
                      ? cn("w-6 opacity-100", topMarks.length > 0 && "ml-2")
                      : cn(
                          "pointer-events-none ml-0 w-0 overflow-hidden opacity-0 group-hover:pointer-events-auto group-hover:w-6 group-hover:overflow-visible group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:w-6 group-focus-within:overflow-visible group-focus-within:opacity-100",
                          topMarks.length > 0 && "group-hover:ml-2 group-focus-within:ml-2",
                        ),
                  )}
                >
                  <HeartButton
                    favourite={state.favourite}
                    onFavourite={onFavourite}
                    className="text-white hover:bg-white/15"
                  />
                </span>
              )}
            </div>
          )}
        </div>
      ) : (
        (topMarks.length > 0 || showHeart) && (
          <div className="pointer-events-auto absolute top-2 right-2 z-10 flex items-center gap-2">
            {topMarks.map((mark) => (
              <TileMarkIcon key={mark} mark={mark} onUpdate={onUpdate} />
            ))}
            {showHeart && onFavourite && (
              <HeartButton
                favourite={state.favourite}
                onFavourite={onFavourite}
                className="text-white hover:bg-white/15"
              />
            )}
          </div>
        )
      )}

      {activeLabels.length > 0 && (
        <div
          className={cn(
            "pointer-events-auto absolute z-10",
            size === "small" ? "bottom-1.5 left-1.5" : "bottom-2 left-3",
            hasStrip &&
              "transition-opacity duration-(--time-state) group-hover:pointer-events-none group-hover:opacity-0 group-focus-within:pointer-events-none group-focus-within:opacity-0",
          )}
        >
          <ListingLabelPills labels={activeLabels} compact />
        </div>
      )}

      {hasStrip && (
        <div className="glass bg-glass-hover-strip pointer-events-none absolute inset-x-0 bottom-0 z-10 flex h-[40px] translate-y-full items-center justify-between gap-2 px-3 opacity-0 transition-[transform,opacity] duration-(--time-state) ease-out group-hover:pointer-events-auto group-hover:translate-y-0 group-hover:opacity-100 group-focus-within:pointer-events-auto group-focus-within:translate-y-0 group-focus-within:opacity-100">
          <div className="flex items-center">
            {look.strip === "switch" && (
              <Switch
                checked={state.on}
                onChange={(next: boolean) => onToggle?.(next)}
                label={title}
                disabled={!onToggle}
              />
            )}
            {look.strip === "lock" && <StripLock />}
          </div>
          {hasVersion && (
            <span className={cn("numeral text-body text-second", hasUpdate && "pr-8")}>
              {version}
            </span>
          )}
        </div>
      )}

      {size === "normal" && hasUpdate && (
        <div className="absolute right-3 bottom-2 z-20">
          <UpdateChip onUpdate={onUpdate} />
        </div>
      )}

      {look.outline && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 z-30 rounded-2xl border-2 border-red-on-picture"
        />
      )}
    </article>
  );
}
