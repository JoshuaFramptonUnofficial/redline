import { validateCatalogue } from "@/catalogue/validate";
import type {
  Bridge,
  CatalogueStatus,
  CloseGameResult,
  DefenderPreference,
  FavouritesBridge,
  FolderPickResult,
  InstalledModInfo,
  InstalledModsSnapshot,
  InstallModResult,
  InstallProgressEvent,
  ModActionResult,
  ModsBridge,
  SetupBridge,
  SetupSnapshot,
  WindowBridge,
} from "./types";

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

function createMockFavourites(): FavouritesBridge {
  let items: string[] = [];
  return {
    async list(): Promise<string[]> {
      return [...items];
    },
    async set(modId: string, favourite: boolean): Promise<string[]> {
      if (favourite) {
        if (!items.includes(modId)) {
          items = [...items, modId];
        }
      } else {
        items = items.filter((id) => id !== modId);
      }
      return [...items];
    },
  };
}

function createMockMods(load: () => Promise<unknown>): ModsBridge {
  const installed = new Map<string, InstalledModInfo>();
  const listeners = new Set<(event: InstallProgressEvent) => void>();
  let gameRunning = false;
  let defenderPref: DefenderPreference = { prompted: false, enabled: true };

  function snapshot(): InstalledModsSnapshot {
    return {
      mods: Array.from(installed.values()).map((mod) => ({ ...mod })),
      gameRunning,
      profileError: null,
      duplicateIds: [],
    };
  }

  function emitProgress(event: InstallProgressEvent) {
    for (const listener of listeners) {
      listener(event);
    }
  }

  return {
    async list(): Promise<InstalledModsSnapshot> {
      return snapshot();
    },

    async setEnabled(modId: string, enabled: boolean): Promise<ModActionResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      const existing = installed.get(modId);
      if (!existing) {
        return {
          outcome: "error",
          reason: "That mod is not installed.",
          snapshot: snapshot(),
        };
      }
      installed.set(modId, { ...existing, enabled });
      return { outcome: "ok", snapshot: snapshot() };
    },

    async install(
      modId: string,
      version?: string | null,
      scanWithDefender?: boolean | null,
    ): Promise<InstallModResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      let title: string;
      let author: string;
      let slot: string;
      let resolvedVersion: string;
      let sizeBytes: number;

      try {
        const envelope = (await load()) as { payload?: unknown } | null;
        const catalogue = validateCatalogue(envelope?.payload);
        const listing = catalogue.listings.find((entry) => entry.id === modId);
        if (!listing) {
          return {
            outcome: "failed",
            reason: "That mod isn't in the mods list.",
            snapshot: snapshot(),
          };
        }
        const chosen =
          (version
            ? listing.versions.find((entry) => entry.version === version)
            : listing.versions[listing.versions.length - 1]) ?? null;
        if (!chosen) {
          return {
            outcome: "failed",
            reason: "That version isn't in the mods list.",
            snapshot: snapshot(),
          };
        }
        if (chosen.pulled !== null) {
          return {
            outcome: "failed",
            reason: "That version was pulled and can't be installed.",
            snapshot: snapshot(),
          };
        }
        title = listing.title;
        author = listing.creator;
        slot = listing.category;
        resolvedVersion = chosen.version;
        sizeBytes = chosen.sizeBytes;
      } catch {
        return {
          outcome: "failed",
          reason: "Can't reach the mods list.",
          snapshot: snapshot(),
        };
      }

      emitProgress({ modId, stage: "downloading", percent: 30 });
      emitProgress({ modId, stage: "verifying", percent: 80 });
      const scan = scanWithDefender ?? defenderPref.enabled;
      if (scan) {
        emitProgress({ modId, stage: "scanning", percent: 92 });
      }
      emitProgress({ modId, stage: "installing", percent: 100 });

      const previous = installed.get(modId);
      installed.set(modId, {
        id: modId,
        displayName: title,
        version: resolvedVersion,
        author,
        slot,
        // Fresh installs never switch on automatically (F3).
        enabled: previous ? previous.enabled : false,
        scanned: scan,
        sizeBytes,
        isFolder: false,
      });

      return {
        outcome: "installed",
        snapshot: snapshot(),
        scanned: scan,
        defenderNotice: null,
      };
    },

    async cancelInstall(): Promise<void> {},

    async remove(modId: string): Promise<ModActionResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      installed.delete(modId);
      return { outcome: "ok", snapshot: snapshot() };
    },

    async openModsFolder(): Promise<void> {},

    async closeGame(): Promise<CloseGameResult> {
      if (!gameRunning) return { outcome: "notRunning" };
      gameRunning = false;
      return { outcome: "closed" };
    },

    async launchGame(): Promise<void> {},

    async defenderPreference(): Promise<DefenderPreference> {
      return { ...defenderPref };
    },

    async setDefenderPreference(enabled: boolean): Promise<DefenderPreference> {
      defenderPref = { prompted: true, enabled };
      return { ...defenderPref };
    },

    onInstallProgress(listener: (event: InstallProgressEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

function createMockSetup(load: () => Promise<unknown>): SetupBridge {
  let termsAcceptedVersion = 0;
  let crashReports = false;
  let confirmed:
    | {
        folderDisplay: string;
        source: "steam" | "manual";
        build: number | null;
        updateWaiting: boolean;
      }
    | null = null;
  let pending:
    | {
        folderDisplay: string;
        source: "steam" | "manual";
        build: number | null;
        updateWaiting: boolean;
      }
    | null = null;

  const suggested = {
    folderDisplay:
      "C:\\Program Files (x86)\\Steam\\steamapps\\common\\The War of the Worlds Red Horizon",
    source: "steam" as const,
    build: 27174492,
    updateWaiting: false,
  };

  async function knownBuilds() {
    try {
      const envelope = (await load()) as { payload?: unknown } | null;
      const catalogue = validateCatalogue(envelope?.payload);
      return [...catalogue.builds].sort((a, b) => {
        if (a.date !== b.date) return b.date.localeCompare(a.date);
        return b.build - a.build;
      });
    } catch {
      return [];
    }
  }

  async function snapshot(): Promise<SetupSnapshot> {
    return {
      termsVersion: 1,
      termsAcceptedVersion,
      crashReports,
      game: confirmed
        ? { status: "ready", ...confirmed }
        : { status: "unset", suggested },
      knownBuilds: await knownBuilds(),
    };
  }

  return {
    state: snapshot,
    async acceptTerms(nextCrashReports: boolean): Promise<SetupSnapshot> {
      termsAcceptedVersion = 1;
      crashReports = nextCrashReports;
      return snapshot();
    },
    async pickGameFolder(): Promise<FolderPickResult> {
      pending = suggested;
      return { outcome: "valid", ...suggested };
    },
    async confirmGameFolder(manualBuild: number | null): Promise<SetupSnapshot> {
      const target = pending ?? confirmed ?? suggested;
      confirmed = {
        ...target,
        build: target.source === "steam" ? target.build : manualBuild,
      };
      pending = null;
      return snapshot();
    },
    recheckGame: snapshot,
    async resetFirstRun(): Promise<SetupSnapshot> {
      termsAcceptedVersion = 0;
      crashReports = false;
      confirmed = null;
      pending = null;
      return snapshot();
    },
  };
}

export function createMockBridge(load: () => Promise<unknown>): Bridge {
  async function loadCatalogue(): Promise<CatalogueStatus> {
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
      return {
        state: "mock",
        catalogue: validateCatalogue(payload),
        stale: false,
        source: "mock",
      };
    } catch (error) {
      return {
        state: "failed",
        reason: error instanceof Error ? error.message : "The mods list is not valid.",
      };
    }
  }

  return {
    kind: "mock",
    setup: createMockSetup(load),
    favourites: createMockFavourites(),
    mods: createMockMods(load),
    window: tabWindow,
    catalogue: loadCatalogue,
    refreshCatalogue: loadCatalogue,
  };
}

async function loadFixture(): Promise<unknown> {
  // Real-only developer browse catalogue (Project 05 Revive alone; no made-up mods).
  const response = await fetch("/fixtures/catalogue/dev-browse.json");
  if (!response.ok) throw new Error(`The server answered ${response.status}.`);
  return response.json();
}

export const mockBridge: Bridge = createMockBridge(loadFixture);
