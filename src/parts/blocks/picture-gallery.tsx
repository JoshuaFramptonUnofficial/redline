import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { ImageOff } from "lucide-react";
import { cn } from "@/lib/utils";
import { neighbourTile, scrollTopToReveal } from "./picture-gallery-logic";
import { PlayBadge, VideoTile } from "./video-tile";
import type { VideoTileMode } from "./video-tile-logic";

export interface GalleryPicture {
  src: string;
  alt: string;
}

/** A listing's video, shown as the gallery's first tile. */
export interface GalleryVideo {
  title: string | null;
  /** A picture address already resolved for display; empty for the plain dark tile. */
  thumbnail: string;
  mode: VideoTileMode;
  onOpenBrowser: () => void;
  loadEmbedId?: () => Promise<string>;
}

export interface PictureGalleryProps {
  pictures: GalleryPicture[];
  /** When present the video is the first tile, ahead of the pictures. */
  video?: GalleryVideo;
  /** Index among the tiles: the video (when there is one) is 0, then the pictures. */
  selected?: number;
  onSelect?: (index: number) => void;
  className?: string;
}

export function PictureGallery({
  pictures,
  video,
  selected,
  onSelect,
  className,
}: PictureGalleryProps) {
  const [internalIndex, setInternalIndex] = useState(0);
  const [failedSrcs, setFailedSrcs] = useState<Record<string, true>>({});
  const columnRef = useRef<HTMLDivElement>(null);

  const offset = video ? 1 : 0;
  const tileCount = pictures.length + offset;
  const rawIndex = selected ?? internalIndex;
  const activeIndex =
    tileCount > 0 ? Math.max(0, Math.min(rawIndex, tileCount - 1)) : 0;
  const videoActive = Boolean(video) && activeIndex === 0;
  const current = videoActive ? undefined : pictures[activeIndex - offset];

  function pick(index: number) {
    if (selected === undefined) {
      setInternalIndex(index);
    }
    onSelect?.(index);
  }

  function markFailed(src: string) {
    setFailedSrcs((prev) => (prev[src] ? prev : { ...prev, [src]: true }));
  }

  // The column is as tall as the big picture and scrolls inside itself: keep the chosen
  // thumbnail in view when it changes (by a click, an arrow key or from outside).
  useEffect(() => {
    const column = columnRef.current;
    const chosen = column?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (!column || !chosen || column.scrollHeight <= column.clientHeight)
      return;
    const columnBox = column.getBoundingClientRect();
    const chosenBox = chosen.getBoundingClientRect();
    column.scrollTop = scrollTopToReveal(
      {
        top: columnBox.top,
        bottom: columnBox.bottom,
        scrollTop: column.scrollTop,
      },
      { top: chosenBox.top, bottom: chosenBox.bottom },
    );
  }, [activeIndex]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    const next = neighbourTile(event.key, activeIndex, tileCount);
    if (next === null) return;
    event.preventDefault();
    pick(next);
    columnRef.current?.querySelectorAll<HTMLElement>("button")[next]?.focus();
  }

  const currentFailed = !current || Boolean(failedSrcs[current.src]);

  const tileClass = (isSelected: boolean) =>
    cn(
      "relative aspect-video w-full cursor-pointer overflow-hidden rounded-lg border bg-window transition-colors duration-(--time-state) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
      isSelected
        ? "border-text ring-1 ring-inset ring-text"
        : "border-line opacity-75 hover:opacity-100",
    );

  return (
    <div
      className={cn(
        "@container grid gap-3",
        tileCount > 1
          ? "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_136px]"
          : "grid-cols-1",
        className,
      )}
    >
      {video && videoActive ? (
        <VideoTile
          // A new key per mount, so leaving the video tile and coming back stops any frame.
          key="video"
          title={video.title}
          thumbnail={video.thumbnail}
          mode={video.mode}
          onOpenBrowser={video.onOpenBrowser}
          loadEmbedId={video.loadEmbedId}
        />
      ) : (
        <div className="relative aspect-video w-full overflow-hidden rounded-2xl border border-line bg-window">
          {currentFailed ? (
            <div className="flex size-full flex-col items-center justify-center gap-2 bg-raised/50 text-second">
              <ImageOff className="size-6" aria-hidden="true" />
              <span className="text-small">No picture</span>
            </div>
          ) : (
            <img
              key={current.src}
              src={current.src}
              alt={current.alt}
              draggable={false}
              onError={() => markFailed(current.src)}
              className="motion-panel-in size-full object-cover select-none"
            />
          )}
        </div>
      )}

      {tileCount > 1 && (
        // As tall as the big picture, however tall its own tile is (the video tile has a line
        // under it): the picture is 16:9 and as wide as the row minus this column and the gap.
        // The thumbnails scroll inside. Under the picture on a narrow window they simply flow.
        <div className="relative lg:h-[calc((100cqw_-_136px_-_0.75rem)*9/16)] lg:self-start">
          <div
            ref={columnRef}
            role="list"
            aria-label="Pictures"
            onKeyDown={handleKeyDown}
            className="grid grid-cols-4 gap-2 sm:grid-cols-6 lg:absolute lg:inset-0 lg:auto-rows-max lg:grid-cols-1 lg:content-start lg:overflow-y-auto lg:p-[3px]"
          >
            {video ? (
              <button
                key="video"
                type="button"
                aria-label="Video"
                aria-pressed={activeIndex === 0}
                onClick={() => pick(0)}
                className={cn("group", tileClass(activeIndex === 0))}
              >
                {video.thumbnail && !failedSrcs[video.thumbnail] ? (
                  <img
                    src={video.thumbnail}
                    alt=""
                    draggable={false}
                    onError={() => markFailed(video.thumbnail)}
                    className="size-full object-cover select-none"
                  />
                ) : (
                  <span className="block size-full bg-linear-to-br from-raised to-black" />
                )}
                <span className="absolute inset-0 flex items-center justify-center">
                  <PlayBadge small />
                </span>
              </button>
            ) : null}
            {pictures.map((picture, pictureIndex) => {
              const index = pictureIndex + offset;
              const isSelected = index === activeIndex;
              const thumbFailed = Boolean(failedSrcs[picture.src]);
              return (
                <button
                  key={`${picture.src}-${index}`}
                  type="button"
                  aria-label={`Picture ${pictureIndex + 1}`}
                  aria-pressed={isSelected}
                  onClick={() => pick(index)}
                  className={tileClass(isSelected)}
                >
                  {thumbFailed ? (
                    <span className="flex size-full items-center justify-center bg-raised text-second">
                      <ImageOff className="size-4" aria-hidden="true" />
                    </span>
                  ) : (
                    <img
                      src={picture.src}
                      alt=""
                      draggable={false}
                      onError={() => markFailed(picture.src)}
                      className="size-full object-cover select-none"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
