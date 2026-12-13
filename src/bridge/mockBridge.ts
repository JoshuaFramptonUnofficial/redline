import { validateCatalogue } from "@/catalogue/validate";
import type { Bridge, CatalogueStatus, WindowBridge } from "./types";

// The mock never checks the catalogue's signature: that is the Rust side's
// job. It loads the same `{ payload, signature }` file the server publishes
// and checks only the payload's shape, so a plain browser sees the same
// "failed" results the real app would.

// In a browser the page sits in a tab, which has its own buttons: there is
// nothing for the title bar to draw and no window of ours to move.
const tabWindow: WindowBridge = {
  drawsButtons: async () => false,
  minimize: async () => {},
  toggleMaximize: async () => {},
  close: async () => {},
  maximized: async () => false,
  onMaximizedChange: () => () => {},
};

export function createMockBridge(load: () => Promise<unknown>): Bridge {
  return {
    kind: "mock",
    window: tabWindow,
    async catalogue(): Promise<CatalogueStatus> {
      let envelope: unknown;
      try {
        envelope = await load();
      } catch {
        return { state: "failed", reason: "Can't reach the mods list." };
      }
      const payload =
        typeof envelope === "object" && envelope !== null
          ? (envelope as { payload?: unknown }).payload
          : undefined;
      try {
        return { state: "mock", catalogue: validateCatalogue(payload) };
      } catch (error) {
        return {
          state: "failed",
          reason: error instanceof Error ? error.message : "The mods list is not valid.",
        };
      }
    },
  };
}

async function loadFixture(): Promise<unknown> {
  const response = await fetch("/fixtures/catalogue/catalogue.json");
  if (!response.ok) throw new Error(`The server answered ${response.status}.`);
  return response.json();
}

export const mockBridge: Bridge = createMockBridge(loadFixture);
