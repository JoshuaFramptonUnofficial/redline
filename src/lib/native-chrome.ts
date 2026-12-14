// Suppresses WebView2 / browser chrome so Redline feels like a native desktop app:
// hides the browser right-click menu outside editable text fields and blocks browser
// reload/print/save/find/history shortcuts (plus DevTools shortcuts in release builds).

const EDITABLE_INPUT_TYPES = new Set([
  "",
  "text",
  "search",
  "url",
  "email",
  "tel",
  "number",
  "password",
]);

export interface KeyboardShortcutLike {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
}

/** True when `target` is an editable text field where right-click copy/paste belongs. */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!target || typeof target !== "object") return false;
  const element = target as {
    tagName?: unknown;
    type?: unknown;
    isContentEditable?: unknown;
    closest?: (selector: string) => unknown;
  };

  if (element.isContentEditable === true) return true;

  const tag = typeof element.tagName === "string" ? element.tagName.toUpperCase() : "";
  if (tag === "TEXTAREA") return true;
  if (tag === "INPUT") {
    const inputType = typeof element.type === "string" ? element.type.toLowerCase() : "";
    return EDITABLE_INPUT_TYPES.has(inputType);
  }

  if (typeof element.closest === "function") {
    return Boolean(element.closest("textarea, [contenteditable='true'], [contenteditable='']"));
  }

  return false;
}

/**
 * True when a keyboard shortcut belongs to a web browser rather than Redline.
 * Standard text-editing shortcuts (Ctrl+C/V/X/A/Z/Y) are always allowed.
 */
export function shouldBlockBrowserShortcut(
  event: KeyboardShortcutLike,
  isDev: boolean,
): boolean {
  const key = event.key;
  const lower = key.toLowerCase();
  const primary = event.ctrlKey || event.metaKey;

  if (key === "F5" || key === "F3") return true;
  if (event.altKey && (key === "ArrowLeft" || key === "ArrowRight")) return true;

  if (primary && !event.altKey) {
    if (lower === "r" || lower === "p" || lower === "s" || lower === "u" || lower === "f" || lower === "g") {
      return true;
    }
  }

  if (!isDev) {
    if (key === "F12") return true;
    if (primary && event.shiftKey && (lower === "i" || lower === "j" || lower === "c")) {
      return true;
    }
  }

  return false;
}

/**
 * Attaches capture-phase listeners suppressing browser context menus and shortcuts.
 * Returns a cleanup callback.
 */
export function installNativeChromeGuards(
  targetWindow: Window = window,
  isDev: boolean = import.meta.env.DEV,
): () => void {
  function handleContextMenu(event: MouseEvent) {
    if (!isEditableTarget(event.target)) {
      event.preventDefault();
    }
  }

  function handleKeyDown(event: KeyboardEvent) {
    if (shouldBlockBrowserShortcut(event, isDev)) {
      event.preventDefault();
      event.stopPropagation();
    }
  }

  targetWindow.addEventListener("contextmenu", handleContextMenu, true);
  targetWindow.addEventListener("keydown", handleKeyDown, true);

  return () => {
    targetWindow.removeEventListener("contextmenu", handleContextMenu, true);
    targetWindow.removeEventListener("keydown", handleKeyDown, true);
  };
}
