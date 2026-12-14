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
  UpdatePreferences,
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
  let updatePrefs: UpdatePreferences = {
    autoUpdateEnabled: false,
    perModOverrides: {},
    saveVersionWarning: false,
  };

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

  async function installSingle(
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
      // Fresh installs stay off (F3); updates preserve enabled state (F6).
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

    async setManyEnabled(modIds: string[], enabled: boolean): Promise<ModActionResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      for (const modId of modIds) {
        const existing = installed.get(modId);
        if (existing) {
          installed.set(modId, { ...existing, enabled });
        }
      }
      return { outcome: "ok", snapshot: snapshot() };
    },

    install: installSingle,

    async installPack(
      packId: string,
      partIds: string[],
      scanWithDefender?: boolean | null,
    ): Promise<InstallModResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      let catalogue;
      try {
        const envelope = (await load()) as { payload?: unknown } | null;
        catalogue = validateCatalogue(envelope?.payload);
      } catch {
        return {
          outcome: "failed",
          reason: "Can't reach the mods list.",
          snapshot: snapshot(),
        };
      }

      const pack = catalogue.listings.find((entry) => entry.id === packId && entry.kind === "pack");
      if (!pack) {
        return {
          outcome: "failed",
          reason: "That pack isn't in the mods list.",
          snapshot: snapshot(),
        };
      }

      const allowedIds = new Set(pack.parts.map((part) => part.modId));
      for (const partId of partIds) {
        if (!allowedIds.has(partId)) {
          return {
            outcome: "failed",
            reason: "That part does not belong to this pack.",
            snapshot: snapshot(),
          };
        }
      }
      for (const part of pack.parts) {
        if (part.required && !partIds.includes(part.modId) && !installed.has(part.modId)) {
          return {
            outcome: "failed",
            reason: "Every required part of the pack must be installed.",
            snapshot: snapshot(),
          };
        }
      }

      let allScanned = true;
      for (let i = 0; i < partIds.length; i += 1) {
        const partId = partIds[i];
        emitProgress({
          modId: packId,
          stage: "downloading",
          percent: Math.round((i / Math.max(1, partIds.length)) * 100),
        });
        const res = await installSingle(partId, null, scanWithDefender);
        if (res.outcome !== "installed") {
          return res;
        }
        if (!res.scanned) allScanned = false;
      }

      emitProgress({ modId: packId, stage: "installing", percent: 100 });
      return {
        outcome: "installed",
        snapshot: snapshot(),
        scanned: allScanned,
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

    async removeMany(modIds: string[]): Promise<ModActionResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      for (const modId of modIds) {
        installed.delete(modId);
      }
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

    async updatePreferences(): Promise<UpdatePreferences> {
      return {
        autoUpdateEnabled: updatePrefs.autoUpdateEnabled,
        perModOverrides: { ...updatePrefs.perModOverrides },
        saveVersionWarning: updatePrefs.saveVersionWarning,
      };
    },

    async setUpdatePreferences(prefs: UpdatePreferences): Promise<UpdatePreferences> {
      updatePrefs = {
        autoUpdateEnabled: Boolean(prefs.autoUpdateEnabled),
        perModOverrides: { ...prefs.perModOverrides },
        saveVersionWarning: Boolean(prefs.saveVersionWarning),
      };
      return {
        autoUpdateEnabled: updatePrefs.autoUpdateEnabled,
        perModOverrides: { ...updatePrefs.perModOverrides },
        saveVersionWarning: updatePrefs.saveVersionWarning,
      };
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
        expiredForDownloads: false,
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
    downloadCounts: async () => ({}),
  };
}

async function loadFixture(): Promise<unknown> {
  // Real-only developer browse catalogue (Project 05 Revive alone; no made-up mods).
  const response = await fetch("/fixtures/catalogue/dev-browse.json");
  if (!response.ok) throw new Error(`The server answered ${response.status}.`);
  return response.json();
}

export const mockBridge: Bridge = createMockBridge(loadFixture);
