import { invoke } from "@tauri-apps/api/core";
import { validateCatalogue } from "@/catalogue/validate";
import type { Bridge, CatalogueStatus } from "./types";

// The catalogue's signature is checked on the Rust side, never here; this
// side only re-checks the shape of what crosses the bridge.

export const tauriBridge: Bridge = {
  kind: "tauri",
  async catalogue(): Promise<CatalogueStatus> {
    try {
      const answer = await invoke<CatalogueStatus>("get_catalogue");
      if (answer.state === "verified") {
        return { state: "verified", catalogue: validateCatalogue(answer.catalogue) };
      }
      if (answer.state === "failed" && typeof answer.reason === "string") {
        return answer;
      }
      return { state: "failed", reason: "The mods list could not be read." };
    } catch (error) {
      // Command rejections from Rust arrive as plain strings; anything else is ours to describe.
      return {
        state: "failed",
        reason: typeof error === "string" ? error : "The mods list could not be read.",
      };
    }
  },
};
