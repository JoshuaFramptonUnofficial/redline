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
}
