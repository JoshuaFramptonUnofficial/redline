import { useState } from "react";
import { ImageOff } from "lucide-react";
import { cn } from "@/lib/utils";

export interface GalleryPicture {
  src: string;
  alt: string;
}

export interface PictureGalleryProps {
  pictures: GalleryPicture[];
  selected?: number;
  onSelect?: (index: number) => void;
  className?: string;
}

export function PictureGallery({
  pictures,
  selected,
  onSelect,
  className,
}: PictureGalleryProps) {
  const [internalIndex, setInternalIndex] = useState(0);
  const [failedSrcs, setFailedSrcs] = useState<Record<string, true>>({});

  const rawIndex = selected ?? internalIndex;
  const activeIndex =
    pictures.length > 0 ? Math.max(0, Math.min(rawIndex, pictures.length - 1)) : 0;
  const current = pictures[activeIndex];

  function pick(index: number) {
    if (selected === undefined) {
      setInternalIndex(index);
    }
    onSelect?.(index);
  }

  function markFailed(src: string) {
    setFailedSrcs((prev) => (prev[src] ? prev : { ...prev, [src]: true }));
  }

  const currentFailed = !current || Boolean(failedSrcs[current.src]);

  return (
    <div
      className={cn(
        "grid gap-3",
        pictures.length > 1
          ? "grid-cols-1 lg:grid-cols-[minmax(0,1fr)_136px]"
          : "grid-cols-1",
        className,
      )}
    >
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

      {pictures.length > 1 && (
        <div
          role="list"
          aria-label="Pictures"
          className="grid grid-cols-4 gap-2 sm:grid-cols-6 lg:grid-cols-1 lg:content-start"
        >
          {pictures.map((picture, index) => {
            const isSelected = index === activeIndex;
            const thumbFailed = Boolean(failedSrcs[picture.src]);
            return (
              <button
                key={`${picture.src}-${index}`}
                type="button"
                aria-label={`Picture ${index + 1}`}
                aria-pressed={isSelected}
                onClick={() => pick(index)}
                className={cn(
                  "relative aspect-video w-full cursor-pointer overflow-hidden rounded-lg border bg-window transition-colors duration-(--time-state) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                  isSelected
                    ? "border-text ring-1 ring-inset ring-text"
                    : "border-line opacity-75 hover:opacity-100",
                )}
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
      )}
    </div>
  );
}
