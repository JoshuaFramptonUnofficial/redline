import { useEffect, useRef, useState } from "react";
import { ExternalLink, Play } from "lucide-react";
import { cn } from "@/lib/utils";
import { Button } from "@/parts/controls";
import {
  pressAction,
  startFrame,
  VIDEO_FRAME_ALLOW,
  VIDEO_FRAME_REFERRER_POLICY,
  VIDEO_FRAME_SANDBOX,
  videoCaption,
  type VideoTileMode,
  type VideoTileState,
} from "./video-tile-logic";

export interface VideoTileProps {
  /** The video's title, shown on the plain tile and as its name; null when the server has none. */
  title: string | null;
  /** A picture address already resolved for display; empty for the plain dark tile. */
  thumbnail: string;
  /**
   * "browser": a press opens the player's browser. "inline": a press loads a frame (nothing is
   * loaded from YouTube before it), and "Open in browser" stays beside it.
   */
  mode: VideoTileMode;
  onOpenBrowser: () => void;
  /** Gives the checked 11-character id; only called in "inline" mode, after a press. */
  loadEmbedId?: () => Promise<string>;
  className?: string;
}

/** Round play badge shared by the stage tile and the small strip tile. */
export function PlayBadge({ small = false }: { small?: boolean }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        "flex items-center justify-center rounded-full bg-black/65 text-white ring-1 ring-white/30 transition-transform duration-(--time-state) group-hover:scale-105",
        small ? "size-7" : "size-16",
      )}
    >
      <Play className={small ? "size-3.5" : "size-7"} fill="currentColor" />
    </span>
  );
}

/**
 * A listing's video. Nothing is loaded from YouTube until the player presses it, and then
 * only in "inline" mode; in "browser" mode nothing is ever framed.
 */
export function VideoTile({
  title,
  thumbnail,
  mode,
  onOpenBrowser,
  loadEmbedId,
  className,
}: VideoTileProps) {
  const [state, setState] = useState<VideoTileState>({ kind: "idle" });
  const [thumbFailed, setThumbFailed] = useState(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  // Without a way to ask for the id the experimental player cannot start: behave as the browser way.
  const effectiveMode: VideoTileMode = mode === "inline" && loadEmbedId ? "inline" : "browser";
  const showPicture = thumbnail.length > 0 && !thumbFailed;
  const name = title && title.length > 0 ? title : "Video";

  function press() {
    const action = pressAction(effectiveMode, state);
    if (action === "openBrowser") {
      onOpenBrowser();
    } else if (action === "loadFrame" && loadEmbedId) {
      setState({ kind: "loading" });
      void startFrame(loadEmbedId).then((next) => {
        if (alive.current) setState(next);
      });
    }
  }

  return (
    <div className={cn("flex flex-col gap-2", className)}>
      <div className="relative aspect-video w-full overflow-hidden rounded-2xl border border-line bg-window">
        {state.kind === "playing" ? (
          <iframe
            title={name}
            src={state.src}
            sandbox={VIDEO_FRAME_SANDBOX}
            referrerPolicy={VIDEO_FRAME_REFERRER_POLICY}
            allow={VIDEO_FRAME_ALLOW}
            allowFullScreen
            className="absolute inset-0 size-full border-0 bg-black"
          />
        ) : (
          <button
            type="button"
            onClick={press}
            disabled={state.kind === "loading"}
            aria-label={`Play video: ${name}`}
            className="group absolute inset-0 flex cursor-pointer items-center justify-center overflow-hidden focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-ring disabled:cursor-progress"
          >
            {showPicture ? (
              <img
                src={thumbnail}
                alt=""
                draggable={false}
                onError={() => setThumbFailed(true)}
                className="absolute inset-0 size-full object-cover select-none"
              />
            ) : (
              <span className="absolute inset-0 flex items-end bg-linear-to-br from-raised to-black p-5">
                <span className="line-clamp-2 max-w-[80%] text-left text-body text-text">
                  {title}
                </span>
              </span>
            )}
            <span className="relative">
              <PlayBadge />
            </span>
          </button>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <span role="status" className="flex min-w-0 items-center gap-1.5 text-small text-second">
          {effectiveMode === "browser" ? (
            <ExternalLink className="size-3.5 shrink-0" aria-hidden="true" />
          ) : null}
          {videoCaption(effectiveMode, state)}
        </span>
        {effectiveMode === "inline" ? (
          <Button variant="plain" icon={ExternalLink} onClick={onOpenBrowser}>
            Open in browser
          </Button>
        ) : null}
      </div>
    </div>
  );
}
