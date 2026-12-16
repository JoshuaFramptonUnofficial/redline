// The rules of a listing's video tile, kept apart from the picture so they can be tested
// without a screen. Nothing here loads anything: it decides what a press does and builds the
// one frame address Redline ever uses.

/** What a press on the tile does: the default opens the browser, the experimental way frames. */
export type VideoTileMode = "browser" | "inline";

export type VideoTileState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "playing"; src: string }
  | { kind: "failed"; message: string };

export type VideoPressAction = "openBrowser" | "loadFrame" | "none";

/** Exactly 11 characters of `[A-Za-z0-9_-]`: the only shape of YouTube id Redline accepts. */
const YOUTUBE_ID_PATTERN = /^[A-Za-z0-9_-]{11}$/;

export function isYoutubeId(value: unknown): value is string {
  return typeof value === "string" && YOUTUBE_ID_PATTERN.test(value);
}

/**
 * The address of the privacy-friendly YouTube frame, or null when `youtubeId` is not exactly
 * 11 characters of `[A-Za-z0-9_-]`. The address is built here from fixed parts and never taken
 * from the catalogue or from the page.
 */
export function embedSrc(youtubeId: unknown): string | null {
  if (!isYoutubeId(youtubeId)) return null;
  return `https://www.youtube-nocookie.com/embed/${youtubeId}?autoplay=1&rel=0`;
}

/**
 * Frame attributes of the experimental player. `sandbox` gives the frame scripts, its own
 * origin and the presentation API but no top navigation, no popups, no forms and no downloads.
 */
export const VIDEO_FRAME_SANDBOX = "allow-scripts allow-same-origin allow-presentation";
export const VIDEO_FRAME_REFERRER_POLICY = "strict-origin-when-cross-origin";
export const VIDEO_FRAME_ALLOW = "autoplay; encrypted-media; picture-in-picture; fullscreen";

export const VIDEO_FRAME_FAILED = "The video could not be started here. Use Open in browser.";

/** What a press does in this mode and state. */
export function pressAction(mode: VideoTileMode, state: VideoTileState): VideoPressAction {
  if (mode === "browser") return "openBrowser";
  return state.kind === "idle" || state.kind === "failed" ? "loadFrame" : "none";
}

/**
 * Asks for the checked id and turns it into the next state. Anything that is not an
 * 11-character id, or a refusal, ends as `failed`: nothing is framed.
 */
export async function startFrame(loadEmbedId: () => Promise<string>): Promise<VideoTileState> {
  try {
    const src = embedSrc(await loadEmbedId());
    return src === null ? { kind: "failed", message: VIDEO_FRAME_FAILED } : { kind: "playing", src };
  } catch {
    return { kind: "failed", message: VIDEO_FRAME_FAILED };
  }
}

/** The short line under the tile. */
export function videoCaption(mode: VideoTileMode, state: VideoTileState): string {
  if (mode === "browser") return "Opens YouTube";
  switch (state.kind) {
    case "idle":
      return "Experimental: the video loads from YouTube when you press play.";
    case "loading":
      return "Loading from YouTube…";
    case "playing":
      return "Experimental. If it will not play, use Open in browser.";
    case "failed":
      return state.message;
  }
}
