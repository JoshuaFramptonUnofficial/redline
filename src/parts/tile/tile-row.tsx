import { Pause, Play } from "lucide-react";
import { listingLabels } from "@/catalogue/labels";
import { cn } from "@/lib/utils";
import { ListingLabelPills, ProgressRing, Switch } from "@/parts/controls";
import type { TileProps } from "./tile";
import {
  CautionTape,
  clampPercent,
  HeartButton,
  pictureFilterClass,
  StripLock,
  TileMarkIcon,
  UpdateChip,
} from "./tile-chrome";
import { resolveTile, tileLabel } from "./tile-state";

export function TileRow({
  title,
  creator,
  picture,
  version,
  testing = false,
  labels,
  state,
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
  const rowMarks = look.marks.filter((mark) => mark !== "update");
  const hasVersion = look.showVersion && Boolean(version);
  const hasControls = Boolean(onFavourite) || look.strip !== "none" || hasVersion || hasUpdate;
  const percent = clampPercent(state.installing);
  const activeLabels = listingLabels({
    labels: labels ? [...labels] : undefined,
    testing,
  });

  return (
    <article
      className={cn(
        "group relative flex h-(--row-height) items-center gap-3 overflow-hidden rounded-lg bg-card px-2 select-none transition-colors duration-(--time-state) hover:bg-raised has-[[data-tile-open]:focus-visible]:outline-2 has-[[data-tile-open]:focus-visible]:outline-offset-2 has-[[data-tile-open]:focus-visible]:outline-ring",
        className,
      )}
    >
      <button
        type="button"
        data-tile-open=""
        onClick={onOpen}
        aria-label={label}
        className="absolute inset-0 z-0 cursor-pointer rounded-lg outline-none"
      />

      <div className="pointer-events-none relative z-10 h-[40px] w-[72px] shrink-0 overflow-hidden rounded-[6px] bg-window">
        <img
          src={picture}
          alt=""
          draggable={false}
          className={cn(
            "size-full object-cover transition-[filter] duration-(--time-state)",
            pictureFilterClass(look.picture),
          )}
        />
        {look.tape && <CautionTape compact />}
        {look.progress && (
          <div className="absolute inset-0 flex items-center justify-center">
            <ProgressRing value={percent} size={24} label={`Installing ${percent}%`} />
          </div>
        )}
      </div>

      <div className="pointer-events-none relative z-10 min-w-0 flex-1">
        <div className="truncate text-body leading-[18px] font-semibold text-text">{title}</div>
        <div className="truncate text-small leading-[16px] text-second">{creator}</div>
      </div>

      {activeLabels.length > 0 && (
        <div className="relative z-10 shrink-0">
          <ListingLabelPills labels={activeLabels} />
        </div>
      )}

      {rowMarks.length > 0 && (
        <div className="relative z-10 flex shrink-0 items-center gap-2">
          {rowMarks.map((mark) => (
            <TileMarkIcon key={mark} mark={mark} />
          ))}
        </div>
      )}

      {!look.progress && pausedPercent !== null && (
        <div className="relative z-10 shrink-0">
          {onResume ? (
            <button
              type="button"
              onClick={onResume}
              aria-label={`Resume ${title} (${clampPercent(pausedPercent)}%)`}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 py-1 text-small text-text transition-colors hover:border-red hover:text-white focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
            >
              <Play className="size-3 fill-current" aria-hidden="true" />
              <span className="numeral">Paused · {clampPercent(pausedPercent)}%</span>
            </button>
          ) : (
            <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-raised px-2.5 py-1 text-small text-second">
              <Pause className="size-3" aria-hidden="true" />
              <span className="numeral">Paused · {clampPercent(pausedPercent)}%</span>
            </span>
          )}
        </div>
      )}

      {hasControls && (
        <div className="relative z-10 flex shrink-0 items-center gap-3">
          {onFavourite && (
            // Keep the slot width stable so switches line up down a list.
            <span
              className={cn(
                "inline-flex size-6 shrink-0 items-center justify-center transition-opacity duration-(--time-state)",
                state.favourite
                  ? "opacity-100"
                  : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100",
              )}
            >
              <HeartButton favourite={state.favourite} onFavourite={onFavourite} />
            </span>
          )}

          {look.strip === "switch" && (
            <Switch
              checked={state.on}
              onChange={(next: boolean) => onToggle?.(next)}
              label={title}
              disabled={!onToggle}
            />
          )}

          {look.strip === "lock" && <StripLock />}

          {hasVersion && (
            <span className="numeral pointer-events-none text-body text-second">{version}</span>
          )}

          {hasUpdate && <UpdateChip onUpdate={onUpdate} />}
        </div>
      )}

      <span
        aria-hidden="true"
        className={cn(
          "pointer-events-none absolute inset-0 z-20 rounded-lg",
          look.outline ? "border-2 border-red-on-picture" : "border border-line",
        )}
      />
    </article>
  );
}
