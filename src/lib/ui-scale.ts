// The interface size: how big the whole interface is drawn, as the webview's zoom.
// Pure rules only; src/lib/use-ui-scale.ts applies them through the bridge.

/** The window's size when it opens (src-tauri/src/window.rs), in CSS pixels at zoom 1. */
export const BASE_WINDOW_WIDTH = 1280;
export const BASE_WINDOW_HEIGHT = 800;
/** Auto never grows past this. */
export const AUTO_SCALE_MAX = 2;
/** Auto moves in steps of this, so a drag across a window edge does not re-zoom on every pixel. */
export const AUTO_SCALE_STEP = 0.05;

/** The fixed sizes of Settings, in percent. Settings stores them as text. */
export const UI_SCALE_PERCENTS = [90, 100, 110, 125, 150, 175, 200] as const;

/** `"auto"` or one of `UI_SCALE_PERCENTS` as text (`"125"`). */
export type UiScaleSetting = "auto" | `${(typeof UI_SCALE_PERCENTS)[number]}`;

export function isUiScaleSetting(value: string): value is UiScaleSetting {
  return value === "auto" || UI_SCALE_PERCENTS.some((percent) => String(percent) === value);
}

/**
 * The zoom for the window's size. `width` and `height` are the window's own size at zoom 1
 * (the physical size divided by the screen's scale), never the page's `innerWidth`, which
 * shrinks as the zoom grows.
 *
 * 1.0 up to the opening size; beyond it the smaller of width/base width and height/base
 * height, rounded to 0.05 and capped at 2.0.
 */
export function autoUiScale(width: number, height: number): number {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return 1;
  const raw = Math.min(width / BASE_WINDOW_WIDTH, height / BASE_WINDOW_HEIGHT);
  if (raw <= 1) return 1;
  const stepped = Math.round(raw / AUTO_SCALE_STEP) * AUTO_SCALE_STEP;
  return Math.min(AUTO_SCALE_MAX, Math.max(1, Number(stepped.toFixed(2))));
}

/** The zoom for a setting; a fixed percentage is used as it is. */
export function uiScaleFactor(setting: UiScaleSetting, width: number, height: number): number {
  return setting === "auto" ? autoUiScale(width, height) : Number(setting) / 100;
}
