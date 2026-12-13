export type { Bridge, CatalogueStatus } from "./types";
export { tauriBridge } from "./tauriBridge";
export { createMockBridge, mockBridge } from "./mockBridge";

import type { Bridge } from "./types";
import { tauriBridge } from "./tauriBridge";
import { mockBridge } from "./mockBridge";

function isTauri(): boolean {
  return "__TAURI_INTERNALS__" in window;
}

export const bridge: Bridge = isTauri() ? tauriBridge : mockBridge;
