import { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Film,
  ImageOff,
  RotateCw,
  X,
} from "lucide-react";
import type { ClipMediaResult } from "@/bridge/types";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { Button, IconButton } from "@/parts/controls";
import { PlayBadge } from "./video-tile";
import {
  formatLightboxCounter,
  lightboxStepIndex,
  UNSANITIZED_CLIP_NOTICE,
} from "./report-media-viewer-logic";

export interface ReportLightboxImage {
  id: string;
  fileName: string;
  sizeLabel: string;
  dataUrl: string | null;
}

export interface ReportImageLightboxProps {
  images: readonly ReportLightboxImage[];
  activeIndex: number | null;
  onIndexChange: (index: number | null) => void;
  onSave: (attachmentId: string) => void;
  savingId?: string | null;
}

/**
 * Full-bleed dark image lightbox for bug report screenshots, matching the
 * PictureGallery look with keyboard navigation, counter, thumbnails and Save.
 */
export function ReportImageLightbox({
  images,
  activeIndex,
  onIndexChange,
  onSave,
  savingId = null,
}: ReportImageLightboxProps) {
  const open = activeIndex !== null && images.length > 0;
  const clampedIndex =
    activeIndex !== null && images.length > 0
      ? Math.max(0, Math.min(activeIndex, images.length - 1))
      : 0;
  const current = open ? images[clampedIndex] : null;

  const onIndexChangeRef = useRef(onIndexChange);
  onIndexChangeRef.current = onIndexChange;

  useEffect(() => {
    if (!open || images.length <= 1) return;

    function handleKeyDown(event: KeyboardEvent) {
      if (event.defaultPrevented) return;
      const next = lightboxStepIndex(event.key, clampedIndex, images.length);
      if (next === null) return;
      event.preventDefault();
      onIndexChangeRef.current(next);
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, clampedIndex, images.length]);

  const hasMultiple = images.length > 1;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) onIndexChange(null);
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex h-[min(90vh,860px)] max-h-[calc(100vh-32px)] w-[min(1200px,calc(100vw-32px))] max-w-[calc(100vw-32px)] flex-col gap-0 overflow-hidden rounded-2xl border border-white/10 bg-black/95 p-0 text-white shadow-2xl ring-0 sm:max-w-[calc(100vw-32px)]"
      >
        <DialogTitle className="sr-only">
          {current ? current.fileName : "Screenshot viewer"}
        </DialogTitle>

        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-white/10 px-5 py-3.5">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="numeral shrink-0 rounded-full border border-white/15 bg-white/10 px-2.5 py-0.5 text-small text-white/90">
              {formatLightboxCounter(clampedIndex, images.length)}
            </span>
            {current && (
              <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
                <span className="truncate text-body font-medium text-white">
                  {current.fileName}
                </span>
                <span className="numeral shrink-0 text-small text-white/65">
                  {current.sizeLabel}
                </span>
              </div>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {current && (
              <Button
                variant="plain"
                icon={Download}
                onClick={() => onSave(current.id)}
                disabled={savingId === current.id}
              >
                Save image
              </Button>
            )}
            <IconButton
              icon={X}
              label="Close"
              onClick={() => onIndexChange(null)}
            />
          </div>
        </header>

        <div className="relative flex min-h-0 flex-1 items-center justify-center bg-black p-4 sm:p-6">
          {hasMultiple && (
            <div className="absolute left-3 z-10 sm:left-5">
              <IconButton
                icon={ChevronLeft}
                label="Previous image"
                onClick={() =>
                  onIndexChange((clampedIndex - 1 + images.length) % images.length)
                }
              />
            </div>
          )}

          {current?.dataUrl ? (
            <img
              key={current.id}
              src={current.dataUrl}
              alt={current.fileName}
              draggable={false}
              className="motion-panel-in max-h-full max-w-full rounded-lg object-contain select-none"
            />
          ) : (
            <div className="flex flex-col items-center justify-center gap-2 text-small text-white/65">
              <ImageOff className="size-6" aria-hidden="true" />
              <span>Preview unavailable</span>
            </div>
          )}

          {hasMultiple && (
            <div className="absolute right-3 z-10 sm:right-5">
              <IconButton
                icon={ChevronRight}
                label="Next image"
                onClick={() => onIndexChange((clampedIndex + 1) % images.length)}
              />
            </div>
          )}
        </div>

        {hasMultiple && (
          <div className="flex shrink-0 items-center justify-center gap-2 overflow-x-auto border-t border-white/10 bg-black/80 px-5 py-3">
            {images.map((image, idx) => {
              const isSelected = idx === clampedIndex;
              return (
                <button
                  key={image.id}
                  type="button"
                  aria-label={`Screenshot ${idx + 1}: ${image.fileName}`}
                  aria-pressed={isSelected}
                  onClick={() => onIndexChange(idx)}
                  className={cn(
                    "relative aspect-video h-14 shrink-0 cursor-pointer overflow-hidden rounded-lg border bg-white/5 transition-opacity focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white",
                    isSelected
                      ? "border-white opacity-100 ring-1 ring-inset ring-white"
                      : "border-white/15 opacity-60 hover:opacity-100",
                  )}
                >
                  {image.dataUrl ? (
                    <img
                      src={image.dataUrl}
                      alt=""
                      draggable={false}
                      className="size-full object-cover select-none"
                    />
                  ) : (
                    <span className="flex size-full items-center justify-center text-white/50">
                      <ImageOff className="size-4" aria-hidden="true" />
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

export interface ReportClipCardProps {
  fileName: string;
  sizeLabel: string;
  sanitized: boolean;
  posterDataUrl: string | null;
  posterLoading?: boolean;
  saving?: boolean;
  feedbackText?: string | null;
  onPlay: () => void;
  onSave: () => void;
  className?: string;
}

/**
 * Displays a bug report video attachment.
 * - Sanitized clips show a 16:9 poster tile + Play button matching VideoTile (click-to-load only).
 * - Legacy unsanitized clips show a safe Download-only row and never offer inline playback.
 */
export function ReportClipCard({
  fileName,
  sizeLabel,
  sanitized,
  posterDataUrl,
  posterLoading = false,
  saving = false,
  feedbackText = null,
  onPlay,
  onSave,
  className,
}: ReportClipCardProps) {
  const [posterFailed, setPosterFailed] = useState(false);

  useEffect(() => {
    setPosterFailed(false);
  }, [posterDataUrl]);

  if (!sanitized) {
    return (
      <div
        className={cn(
          "flex flex-col gap-2 rounded-xl border border-line bg-raised p-4",
          className,
        )}
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 flex-1 items-center gap-3">
            <span className="inline-flex size-9 shrink-0 items-center justify-center rounded-lg border border-line bg-card text-second">
              <Film className="size-4" aria-hidden="true" />
            </span>
            <div className="min-w-0 flex-1">
              <p className="truncate text-body text-text">{fileName}</p>
              <p className="text-small text-second">
                <span className="numeral">{sizeLabel}</span>
                <span aria-hidden="true"> · </span>
                <span>{UNSANITIZED_CLIP_NOTICE}</span>
              </p>
            </div>
          </div>

          <Button
            variant="plain"
            icon={Download}
            onClick={onSave}
            disabled={saving}
          >
            Save clip
          </Button>
        </div>

        {feedbackText && (
          <p className="text-small text-second">{feedbackText}</p>
        )}
      </div>
    );
  }

  const showPoster = Boolean(posterDataUrl) && !posterFailed;

  return (
    <div
      className={cn(
        "flex flex-col gap-3 rounded-xl border border-line bg-raised p-3",
        className,
      )}
    >
      <div className="relative aspect-video w-full overflow-hidden rounded-xl border border-line bg-window">
        <button
          type="button"
          onClick={onPlay}
          aria-label={`Play clip: ${fileName}`}
          className="group absolute inset-0 flex cursor-pointer items-center justify-center overflow-hidden focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-ring"
        >
          {showPoster && posterDataUrl ? (
            <img
              src={posterDataUrl}
              alt=""
              draggable={false}
              onError={() => setPosterFailed(true)}
              className="absolute inset-0 size-full object-cover select-none"
            />
          ) : (
            <span
              className="absolute inset-0 flex flex-col items-start justify-end gap-1.5 bg-linear-to-br from-raised to-black p-5"
              aria-busy={posterLoading || undefined}
            >
              <Film
                className="size-5 text-white/60"
                aria-hidden="true"
              />
              <span className="line-clamp-2 max-w-[85%] text-left text-body text-white/90">
                {fileName}
              </span>
            </span>
          )}
          <span className="relative">
            <PlayBadge />
          </span>
        </button>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 px-1">
        <div className="min-w-0 flex-1">
          <p className="truncate text-body text-text">{fileName}</p>
          <p className="text-small text-second">
            <span className="numeral">{sizeLabel}</span>
            <span aria-hidden="true"> · </span>
            <span>Click play to load clip</span>
          </p>
        </div>

        <Button
          variant="plain"
          icon={Download}
          onClick={onSave}
          disabled={saving}
        >
          Save clip
        </Button>
      </div>

      {feedbackText && (
        <p className="px-1 text-small text-second">{feedbackText}</p>
      )}
    </div>
  );
}

export interface ReportClipModalTarget {
  id: string;
  fileName: string;
  sizeLabel: string;
  posterDataUrl: string | null;
}

export interface ReportClipPlayerModalProps {
  clip: ReportClipModalTarget | null;
  onClose: () => void;
  onLoadClip: (attachmentId: string) => Promise<ClipMediaResult | null>;
  onSave: (attachmentId: string) => void;
  saving?: boolean;
}

type ClipLoadState =
  | { status: "idle" }
  | { status: "loading" }
  | { status: "ready"; objectUrl: string }
  | { status: "error"; message: string };

/**
 * Click-to-play modal video viewer for server-sanitized report clips.
 * Fetches clip bytes via the bridge only while open, plays from a local `blob:` URL,
 * and revokes the `blob:` URL immediately when closed or unmounted.
 */
export function ReportClipPlayerModal({
  clip,
  onClose,
  onLoadClip,
  onSave,
  saving = false,
}: ReportClipPlayerModalProps) {
  const [loadState, setLoadState] = useState<ClipLoadState>({ status: "idle" });
  const [reloadTick, setReloadTick] = useState(0);

  const onLoadClipRef = useRef(onLoadClip);
  onLoadClipRef.current = onLoadClip;

  const clipId = clip?.id ?? null;

  useEffect(() => {
    if (!clipId) {
      setLoadState({ status: "idle" });
      return;
    }

    let cancelled = false;
    let createdUrl: string | null = null;
    setLoadState({ status: "loading" });

    void onLoadClipRef
      .current(clipId)
      .then((result) => {
        if (cancelled) return;
        if (!result || result.bytes.byteLength === 0) {
          setLoadState({
            status: "error",
            message: "Could not load this video clip.",
          });
          return;
        }
        const blob = new Blob([new Uint8Array(result.bytes)], {
          type: result.mimeType,
        });
        createdUrl = URL.createObjectURL(blob);
        setLoadState({ status: "ready", objectUrl: createdUrl });
      })
      .catch(() => {
        if (cancelled) return;
        setLoadState({
          status: "error",
          message: "Could not load this video clip.",
        });
      });

    return () => {
      cancelled = true;
      if (createdUrl) {
        URL.revokeObjectURL(createdUrl);
      }
    };
  }, [clipId, reloadTick]);

  return (
    <Dialog
      open={clip !== null}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="flex max-h-[calc(100vh-32px)] w-[min(1040px,calc(100vw-32px))] max-w-[calc(100vw-32px)] flex-col gap-0 overflow-hidden rounded-2xl border border-white/10 bg-black/95 p-0 text-white shadow-2xl ring-0 sm:max-w-[calc(100vw-32px)]"
      >
        <DialogTitle className="sr-only">
          {clip ? clip.fileName : "Clip player"}
        </DialogTitle>

        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-white/10 px-5 py-3.5">
          <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2.5 gap-y-0.5">
            <span className="truncate text-body font-medium text-white">
              {clip?.fileName ?? "Clip"}
            </span>
            {clip && (
              <span className="numeral shrink-0 text-small text-white/65">
                {clip.sizeLabel}
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {clip && (
              <Button
                variant="plain"
                icon={Download}
                onClick={() => onSave(clip.id)}
                disabled={saving}
              >
                Save clip
              </Button>
            )}
            <IconButton icon={X} label="Close" onClick={onClose} />
          </div>
        </header>

        <div className="flex min-h-[280px] flex-1 items-center justify-center bg-black p-4 sm:p-6">
          {loadState.status === "ready" ? (
            <video
              controls
              controlsList="nodownload"
              disablePictureInPicture
              preload="metadata"
              playsInline
              src={loadState.objectUrl}
              poster={clip?.posterDataUrl ?? undefined}
              className="max-h-[72vh] w-full rounded-xl bg-black outline-none"
            />
          ) : loadState.status === "error" ? (
            <div className="flex flex-col items-center justify-center gap-3 py-10 text-center">
              <Film className="size-6 text-white/60" aria-hidden="true" />
              <p className="text-body text-white/85">{loadState.message}</p>
              <Button
                variant="plain"
                icon={RotateCw}
                onClick={() => setReloadTick((tick) => tick + 1)}
              >
                Try again
              </Button>
            </div>
          ) : (
            <div
              className="flex aspect-video w-full max-w-[720px] flex-col items-center justify-center gap-2 rounded-xl border border-white/10 bg-white/5 text-small text-white/75"
              aria-busy="true"
            >
              <Film className="size-6 text-white/60" aria-hidden="true" />
              <span>Loading clip…</span>
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
