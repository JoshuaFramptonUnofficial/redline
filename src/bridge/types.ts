// The seam between the interface and the rest of the app: screens only ever
// call a Bridge, never the Tauri API and never fetch, so the interface stays
// cheap to change later.

import type { Catalogue } from "@/catalogue/types";

/** `verified` and `mock` both carry a catalogue the bridge has already validated. */
export type CatalogueStatus =
  | { state: "verified"; catalogue: Catalogue }
  | { state: "failed"; reason: string }
  | { state: "mock"; catalogue: Catalogue };

export interface Bridge {
  /** "tauri" in the real app window, "mock" in a plain browser. */
  readonly kind: "tauri" | "mock";
  catalogue(): Promise<CatalogueStatus>;
  /** The window the interface is shown in. */
  readonly window: WindowBridge;
}

/** What the title bar needs of the window itself. */
export interface WindowBridge {
  /**
   * True when the title bar has to draw the window's buttons itself, because
   * the system draws none (docs/PLAN-02-THE-PARTS.md, D1).
   */
  drawsButtons(): Promise<boolean>;
  minimize(): Promise<void>;
  toggleMaximize(): Promise<void>;
  close(): Promise<void>;
  /** True while the window fills the screen. The maximise button shows another glyph then. */
  maximized(): Promise<boolean>;
  /** Calls `listener` when the window is maximised or restored. Returns what stops the calls. */
  onMaximizedChange(listener: (maximized: boolean) => void): () => void;
}
