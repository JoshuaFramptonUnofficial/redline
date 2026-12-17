import { useEffect } from "react";
import { bridge } from "@/bridge";
import { uiScaleFactor, type UiScaleSetting } from "./ui-scale";

const RESIZE_DEBOUNCE_MS = 120;

/**
 * Keeps the webview's zoom at the interface size. A fixed setting is applied once; auto is
 * worked out from the window's size and again, debounced, whenever the window is resized.
 * `null` (settings not read yet) leaves the zoom alone. A factor already applied is not sent again.
 */
export function useUiScale(setting: UiScaleSetting | null): void {
  useEffect(() => {
    if (setting === null) return;
    let cancelled = false;
    let applied: number | null = null;
    let timer: number | undefined;

    const apply = async () => {
      try {
        const { width, height } = await bridge.window.size();
        const factor = uiScaleFactor(setting, width, height);
        if (cancelled || factor === applied) return;
        applied = factor;
        await bridge.window.setUiScale(factor);
      } catch {
        // The zoom stays as it was; the next resize or setting tries again.
        applied = null;
      }
    };

    void apply();
    const stop =
      setting === "auto"
        ? bridge.window.onSizeChange(() => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => void apply(), RESIZE_DEBOUNCE_MS);
          })
        : () => {};

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      stop();
    };
  }, [setting]);
}
