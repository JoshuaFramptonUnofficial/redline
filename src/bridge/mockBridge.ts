import type { CatalogueListing } from "@/catalogue/types";
import { isUiScaleSetting } from "@/lib/ui-scale";
import { validateCatalogue } from "@/catalogue/validate";
import type {
  AccountBridge,
  AttachmentPreviewResult,
  Bridge,
  BugReport,
  CacheBridge,
  CacheStatus,
  CatalogueStatus,
  CleanCacheResult,
  ClipMediaResult,
  CloseGameResult,
  CloudSyncData,
  CloudSyncPushPayload,
  DeepLinkBridge,
  DefenderChoice,
  DefenderPreference,
  DraftAttachment,
  EditReportInput,
  FavouritesBridge,
  FlagReportResult,
  FlushOutboxResult,
  FolderPickResult,
  GameFolderDetection,
  InstalledModInfo,
  InstalledModsSnapshot,
  InstalledOverlayInfo,
  InstalledToolInfo,
  InstallModResult,
  InstallProgressEvent,
  LauncherIntent,
  LauncherSettings,
  LauncherTheme,
  LinuxBridge,
  LinuxLayout,
  LinuxLayoutStatus,
  ListReportsFilter,
  MeTooResult,
  ModActionResult,
  ModsBridge,
  MyReportsSnapshot,
  OverlayActionResult,
  OverlayFilesCheck,
  PagedBugReports,
  PausedDownloadInfo,
  PickAttachmentsResult,
  PlayerAccount,
  PlayerReportSummary,
  PlayerSupportSummary,
  PreparedLogSummary,
  PublicReportAttachment,
  QueuedBugReport,
  QueuedSubmissionsSnapshot,
  QueuedSupportRequest,
  ReportCountsRecord,
  ReportsBridge,
  SaveAttachmentResult,
  ScanFileResult,
  SendQueuedResult,
  SettingsBridge,
  SetupBridge,
  SetupSnapshot,
  SimilarBugReport,
  SimilarReportsTarget,
  StartLoginResult,
  SubmitBugReportInput,
  SubmitBugReportResult,
  SubmitSupportInput,
  SubmitSupportResult,
  SupportBridge,
  SupportReplyResult,
  SupportThreadDetail,
  UpdatePreferences,
  UpdaterBridge,
  VideoBridge,
  WhereThingsAre,
  WindowBridge,
  WinePrefixPickResult,
} from "./types";
import { type MockCreatorOptions, createMockCreator } from "./mockCreator";
import {
  MOCK_KEPT_VERSIONS,
  type MockOpenRhOptions,
  type MockVersionsOptions,
  createMockOpenRh,
  createMockVersions,
} from "./mockOpenrh";

// The mock never checks the catalogue's signature: that is the Rust side's
// job. It loads the same `{ payload, signature }` file the server publishes
// and checks only the payload's shape, so a plain browser sees the same
// "failed" results the real app would.

// In a browser the page sits in a tab, which has its own buttons: there is
// nothing for the title bar to draw and no window of ours to move.
function createTabWindow(onUiScale?: (factor: number) => void): WindowBridge {
  return {
    drawsButtons: async () => false,
    minimize: async () => {},
    toggleMaximize: async () => {},
    close: async () => {},
    maximized: async () => false,
    onMaximizedChange: () => () => {},
    // A tab is never zoomed by us, so its own size is the size at zoom 1.
    size: async () =>
      typeof window === "undefined"
        ? { width: 1280, height: 800 }
        : { width: window.innerWidth, height: window.innerHeight },
    onSizeChange(listener) {
      if (typeof window === "undefined") return () => {};
      window.addEventListener("resize", listener);
      return () => window.removeEventListener("resize", listener);
    },
    // Like Rust, keeps the factor between 0.75 and 2.5; there is no webview to zoom.
    async setUiScale(factor) {
      onUiScale?.(Number.isFinite(factor) ? Math.min(2.5, Math.max(0.75, factor)) : 1);
    },
  };
}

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

/** Add-on troubles the stand-in can have (tests and `?addons=`). */
export interface MockAddonOptions {
  /** Two add-ons that are not in the mods list are installed; `example.first` is on. */
  unlisted?: boolean;
  /** Redline installed OpenRH 0.3.0, which is on or off as an overlay. */
  openrh?: "on" | "off";
  /** Only one overlay can be on at a time. */
  clash?: boolean;
  /** Installed overlays lost two of their files. */
  missing?: boolean;
  /** Files in the game folder that Redline did not install. */
  leftovers?: boolean;
  /** Windows Defender can't check any download. */
  scanFails?: boolean;
  /** Windows Defender finds something in every download. */
  flagged?: boolean;
  /** Redline's own copy of installed overlays is gone until they are installed again. */
  lost?: boolean;
}

const FLAGGED_REASON = "Windows Defender flagged this file. It hasn't been installed.";
const SCAN_FAILED_REASON =
  "Windows Defender couldn't check this file. It hasn't been installed.";

function createMockMods(
  load: () => Promise<unknown>,
  addons: MockAddonOptions = {},
): ModsBridge {
  const installed = new Map<string, InstalledModInfo>();
  /** Overlays installed in this run: with `lost`, only the ones that were here before lost their copy. */
  const restored = new Set<string>();
  const tools = new Map<string, InstalledToolInfo>();
  const overlays = new Map<string, InstalledOverlayInfo>(
    (addons.unlisted ? ["example.first", "example.second"] : []).map((id, index) => [
      id,
      {
        id,
        version: "1.0.0",
        sha256: "0".repeat(64),
        sizeBytes: 4_200_000,
        enabled: index === 0,
        scanned: true,
        excludedDefender: false,
        installedAt: "2026-12-01T00:00:00Z",
        fileCount: 12,
      },
    ]),
  );
  if (addons.openrh) {
    overlays.set("openrh", {
      id: "openrh",
      version: "0.3.0",
      sha256: "0".repeat(64),
      sizeBytes: 42_000_000,
      enabled: addons.openrh === "on",
      scanned: true,
      excludedDefender: false,
      installedAt: "2026-12-28T00:00:00Z",
      fileCount: 40,
    });
  }
  let missingOverlayFiles = addons.missing ? ["dxgi.dll", "ReShade/Shaders/Clarity.fx"] : [];
  // Packs installed through the mock (see `installedPacks` on the snapshot).
  let installedPacks: string[] = [];
  const paused = new Map<string, PausedDownloadInfo>();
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
      tools: Array.from(tools.values()).map((tool) => ({ ...tool })),
      overlays: Array.from(overlays.values()).map((overlay) => ({ ...overlay })),
      installedPacks: [...installedPacks],
    };
  }

  // Like Rust: a remembered pack is forgotten once none of its parts is left on the PC.
  async function forgetEmptiedPacks(): Promise<void> {
    if (installedPacks.length === 0) return;
    try {
      const envelope = (await load()) as { payload?: unknown } | null;
      const catalogue = validateCatalogue(envelope?.payload);
      installedPacks = installedPacks.filter((packId) => {
        const pack = catalogue.listings.find(
          (entry) => entry.id === packId && entry.kind === "pack",
        );
        if (!pack || pack.parts.length === 0) return true;
        return pack.parts.some((part) => installed.has(part.modId));
      });
    } catch {
      // Without a catalogue nothing can be judged, so everything stays remembered.
    }
  }

  async function detectableOverlays(): Promise<{ listingId: string; fileCount: number }[]> {
    try {
      const envelope = (await load()) as { payload?: unknown } | null;
      const catalogue = validateCatalogue(envelope?.payload);
      const found: { listingId: string; fileCount: number }[] = [];
      for (const listing of catalogue.listings) {
        if (listing.kind !== "overlay" || overlays.has(listing.id)) continue;
        const paths = listing.versions.find((v) => (v.signaturePaths?.length ?? 0) > 0)?.signaturePaths;
        if (paths) found.push({ listingId: listing.id, fileCount: paths.length });
      }
      return found;
    } catch {
      return [];
    }
  }

  // Tools and overlays install like a mod in the mock: progress, then a record of their own.
  async function installExtra(
    kind: "tool" | "overlay",
    listingId: string,
    version: string | null,
    choice: DefenderChoice,
    enableAfter: boolean,
  ): Promise<InstallModResult> {
    if (gameRunning && kind === "overlay") {
      return { outcome: "gameRunning", snapshot: snapshot() };
    }
    try {
      const envelope = (await load()) as { payload?: unknown } | null;
      const catalogue = validateCatalogue(envelope?.payload);
      const listing = catalogue.listings.find((entry) => entry.id === listingId && entry.kind === kind);
      const versions = listing?.versions ?? [];
      const chosen =
        (version
          ? versions.find((entry) => entry.version === version)
          : versions[versions.length - 1]) ?? null;
      if (!listing || !chosen || chosen.pulled !== null) {
        return { outcome: "failed", reason: "That version isn't available.", snapshot: snapshot() };
      }
      if (listing.packOnly && kind !== "overlay") {
        return {
          outcome: "failed",
          reason: "This is part of a pack. Install the pack to get it.",
          snapshot: snapshot(),
        };
      }
      emitProgress({ modId: listingId, stage: "downloading", percent: 30 });
      emitProgress({ modId: listingId, stage: "verifying", percent: 80 });
      const scanned = choice === "scan";
      if (scanned) emitProgress({ modId: listingId, stage: "scanning", percent: 92 });
      if (scanned && addons.scanFails) {
        return { outcome: "scanFailed", reason: SCAN_FAILED_REASON, snapshot: snapshot() };
      }
      emitProgress({ modId: listingId, stage: "installing", percent: 100 });
      const installedAt = new Date().toISOString();
      if (kind === "tool") {
        tools.set(listingId, {
          id: listingId,
          version: chosen.version,
          sizeBytes: chosen.sizeBytes,
          startFile: chosen.startFile ?? null,
          scanned,
          excludedDefender: false,
          installedAt,
        });
      } else {
        restored.add(listingId);
        const previous = overlays.get(listingId);
        overlays.set(listingId, {
          id: listingId,
          version: chosen.version,
          sha256: chosen.bundleSha256,
          sizeBytes: chosen.sizeBytes,
          enabled: previous ? previous.enabled : enableAfter,
          scanned,
          excludedDefender: false,
          installedAt,
          fileCount: 12,
        });
      }
      return { outcome: "installed", snapshot: snapshot(), scanned, defenderNotice: null };
    } catch {
      return { outcome: "failed", reason: "Can't reach the mods list.", snapshot: snapshot() };
    }
  }

  function emitProgress(event: InstallProgressEvent) {
    for (const listener of listeners) {
      listener(event);
    }
  }

  // `viaPack` is true only when a pack install asks for one of its own parts: a pack-only
  // listing is never installed on its own (as in Rust).
  async function installPart(
    modId: string,
    version: string | null | undefined,
    scanWithDefender: boolean | null | undefined,
    viaPack: boolean,
  ): Promise<InstallModResult> {
    if (gameRunning) {
      return { outcome: "gameRunning", snapshot: snapshot() };
    }
    let title: string;
    let author: string;
    let slot: string;
    let resolvedVersion: string;
    let sizeBytes: number;
    let sha256: string;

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
      if (listing.packOnly && !viaPack) {
        return {
          outcome: "failed",
          reason: "This is part of a pack. Install the pack to get it.",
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
      sha256 = chosen.bundleSha256.toLowerCase();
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
      if (addons.flagged) {
        return { outcome: "failed", reason: FLAGGED_REASON, snapshot: snapshot() };
      }
      if (addons.scanFails) {
        return { outcome: "scanFailed", reason: SCAN_FAILED_REASON, snapshot: snapshot() };
      }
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
      // The hash the real installer verified at download: the mock knows the file at once.
      sha256,
      hashPending: false,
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

    install: (modId, version, scanWithDefender) =>
      installPart(modId, version, scanWithDefender, false),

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
        const res = await installPart(partId, null, scanWithDefender, true);
        if (res.outcome !== "installed") {
          return res;
        }
        if (!res.scanned) allScanned = false;
      }

      if (!installedPacks.includes(packId)) installedPacks = [...installedPacks, packId];
      emitProgress({ modId: packId, stage: "installing", percent: 100 });
      return {
        outcome: "installed",
        snapshot: snapshot(),
        scanned: allScanned,
        defenderNotice: null,
      };
    },

    async pauseInstall(): Promise<void> {},

    async listPausedDownloads(): Promise<PausedDownloadInfo[]> {
      return Array.from(paused.values()).map((item) => ({ ...item }));
    },

    async cancelInstall(modId: string): Promise<void> {
      paused.delete(modId);
    },

    async remove(modId: string): Promise<ModActionResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      installed.delete(modId);
      await forgetEmptiedPacks();
      return { outcome: "ok", snapshot: snapshot() };
    },

    async removeMany(modIds: string[]): Promise<ModActionResult> {
      if (gameRunning) {
        return { outcome: "gameRunning", snapshot: snapshot() };
      }
      for (const modId of modIds) {
        installed.delete(modId);
      }
      await forgetEmptiedPacks();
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

    async scanFile(): Promise<ScanFileResult> {
      return { outcome: "clean", fileName: "Project-05-Revive-v2.2.1.wotwmod" };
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

    installTool: (toolId, version, defenderChoice) =>
      installExtra("tool", toolId, version, defenderChoice, false),

    async openTool(): Promise<void> {},

    async openToolFolder(): Promise<void> {},

    async removeTool(toolId: string): Promise<ModActionResult> {
      tools.delete(toolId);
      return { outcome: "ok", snapshot: snapshot() };
    },

    installOverlay: (overlayId, version, defenderChoice, enableAfter) =>
      installExtra("overlay", overlayId, version, defenderChoice, enableAfter),

    async setOverlayEnabled(overlayId: string, enabled: boolean): Promise<OverlayActionResult> {
      if (gameRunning) return { outcome: "gameRunning", snapshot: snapshot() };
      const existing = overlays.get(overlayId);
      if (!existing) {
        return { outcome: "error", reason: "That overlay is not installed.", snapshot: snapshot() };
      }
      if (addons.lost && !restored.has(overlayId)) {
        return {
          outcome: "copyMissing",
          reason: "Redline's own copy of this is gone, maybe taken by an antivirus program.",
          snapshot: snapshot(),
        };
      }
      const other = [...overlays.values()].find((entry) => entry.enabled && entry.id !== overlayId);
      if (enabled && addons.clash && other) {
        return {
          outcome: "conflict",
          reason: `Overlay conflict: "${other.id}" already manages "dxgi.dll".`,
          conflictWith: other.id,
          snapshot: snapshot(),
        };
      }
      overlays.set(overlayId, { ...existing, enabled });
      return { outcome: "ok", snapshot: snapshot() };
    },

    async removeOverlay(overlayId: string): Promise<OverlayActionResult> {
      if (gameRunning) return { outcome: "gameRunning", snapshot: snapshot() };
      overlays.delete(overlayId);
      return { outcome: "ok", snapshot: snapshot(), keptFiles: [] };
    },

    // The stand-in never has a file the player changed.
    async overlayModifiedFiles(overlayId: string): Promise<string[]> {
      if (!overlays.has(overlayId)) throw "That overlay is not installed.";
      return [];
    },

    async checkOverlayFiles(overlayId: string, repair: boolean): Promise<OverlayFilesCheck> {
      if (!overlays.has(overlayId)) throw "That overlay is not installed.";
      if (repair) missingOverlayFiles = [];
      return { total: 12, missing: missingOverlayFiles, changed: [], needsDownload: false };
    },

    async openOverlayFolder(): Promise<void> {},

    async openSourceUrl(listingId: string): Promise<void> {
      const envelope = (await load()) as { payload?: unknown } | null;
      const catalogue = validateCatalogue(envelope?.payload);
      const listing = catalogue.listings.find((entry) => entry.id === listingId);
      if (!listing) throw new Error("That mod is not in the mods list.");
      if (!listing.sourceUrl) throw new Error("That mod has no source code link.");
    },

    // The stand-in "finds" every overlay listing that carries a signature and is not installed,
    // so the section can be seen in a browser; nothing is found in the test catalogue.
    async detectGameFolderOverlays(): Promise<GameFolderDetection> {
      return {
        matches: await detectableOverlays(),
        others: addons.leftovers
          ? [{ id: "mods", label: "Mods folder: OpenRH.Bench.dll, WorldWatch.dll" }]
          : [],
      };
    },

    async adoptDetectedOverlay(listingId: string): Promise<OverlayActionResult> {
      if (gameRunning) return { outcome: "gameRunning", snapshot: snapshot() };
      const found = (await detectableOverlays()).find((entry) => entry.listingId === listingId);
      if (!found) {
        return {
          outcome: "error",
          reason: "These files are no longer in your game folder.",
          snapshot: snapshot(),
        };
      }
      overlays.set(listingId, {
        id: listingId,
        version: "unknown",
        // A fingerprint of the files, never a ZIP hash (as in Rust).
        sha256: "0".repeat(64),
        sizeBytes: 0,
        enabled: true,
        scanned: false,
        excludedDefender: false,
        installedAt: new Date().toISOString(),
        fileCount: found.fileCount,
      });
      return { outcome: "ok", snapshot: snapshot() };
    },

    async getDefenderExceptionFolders(targets) {
      const folders: string[] = [];
      for (const target of targets) {
        if (target.kind === "mod") {
          const data = "C:\\Users\\Player\\AppData\\LocalLow\\FlipSwitch Games\\War of the Worlds";
          folders.push(`${data}\\Mods`, `${data}\\WotWMods\\Downloads`);
          continue;
        }
        const { kind, id } = target;
        if (kind === "overlay") {
          const gameFolder = "C:\\Games\\The War of the Worlds Red Horizon";
          if (!folders.includes(gameFolder)) folders.push(gameFolder);
        }
        const own = `C:\\Users\\Player\\AppData\\Local\\Redline\\${kind === "tool" ? "Tools" : "Overlays"}\\${id}`;
        if (!folders.includes(own)) folders.push(own);
      }
      return folders;
    },

    // The stand-in never has a hash pending, so there is nothing to announce.
    onModsHashed(): () => void {
      return () => {};
    },

    onInstallProgress(listener: (event: InstallProgressEvent) => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}

interface MockPrefsState {
  theme: LauncherTheme;
  intent: LauncherIntent | null;
}

function isLauncherTheme(value: unknown): value is LauncherTheme {
  return value === "dark" || value === "light";
}

function isLauncherIntent(value: unknown): value is LauncherIntent | null {
  return value === null || value === "playing" || value === "creating" || value === "research";
}

function createMockSetup(load: () => Promise<unknown>, prefs: MockPrefsState): SetupBridge {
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
      termsVersion: 5,
      termsAcceptedVersion,
      crashReports,
      theme: prefs.theme,
      intent: prefs.intent,
      game: confirmed
        ? { status: "ready", ...confirmed }
        : { status: "unset", suggested },
      knownBuilds: await knownBuilds(),
    };
  }

  return {
    state: snapshot,
    async acceptTerms(nextCrashReports: boolean): Promise<SetupSnapshot> {
      termsAcceptedVersion = 5;
      crashReports = nextCrashReports;
      return snapshot();
    },
    async setTheme(nextTheme: LauncherTheme): Promise<SetupSnapshot> {
      if (!isLauncherTheme(nextTheme)) {
        throw new Error("Choose Dark or Light mode.");
      }
      prefs.theme = nextTheme;
      return snapshot();
    },
    async setIntent(nextIntent: LauncherIntent | null): Promise<SetupSnapshot> {
      if (!isLauncherIntent(nextIntent)) {
        throw new Error("Choose a valid setup option.");
      }
      prefs.intent = nextIntent;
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
      prefs.theme = "dark";
      prefs.intent = null;
      confirmed = null;
      pending = null;
      return snapshot();
    },
  };
}

function sanitizeSkippedUpdateVersion(value: string | null | undefined): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, 64);
}

function createMockSettings(prefs: MockPrefsState): SettingsBridge {
  let current: LauncherSettings = {
    startPage: "home",
    glassEnabled: true,
    cacheAutoClean: false,
    crashReports: false,
    videoInApp: true,
    uiScale: "auto",
    theme: prefs.theme,
    intent: prefs.intent,
    autoDownloadLauncherUpdates: true,
    skippedUpdateVersion: null,
    accountPromptDismissed: false,
  };
  return {
    async get() {
      return { ...current, theme: prefs.theme, intent: prefs.intent };
    },
    async set(next) {
      // Like Rust: only auto or a listed percentage is saved.
      if (!isUiScaleSetting(next.uiScale)) {
        throw new Error("Choose Auto or one of the listed interface sizes.");
      }
      const nextTheme = next.theme ?? prefs.theme;
      if (!isLauncherTheme(nextTheme)) {
        throw new Error("Choose Dark or Light mode.");
      }
      const nextIntent = next.intent === undefined ? prefs.intent : next.intent;
      if (!isLauncherIntent(nextIntent)) {
        throw new Error("Choose a valid setup option.");
      }
      const nextAutoDownload =
        next.autoDownloadLauncherUpdates ?? current.autoDownloadLauncherUpdates ?? true;
      const nextSkippedVersion =
        next.skippedUpdateVersion === undefined
          ? (current.skippedUpdateVersion ?? null)
          : sanitizeSkippedUpdateVersion(next.skippedUpdateVersion);
      prefs.theme = nextTheme;
      prefs.intent = nextIntent;
      current = {
        ...next,
        theme: nextTheme,
        intent: nextIntent,
        autoDownloadLauncherUpdates: nextAutoDownload,
        skippedUpdateVersion: nextSkippedVersion,
        minimizeOnPlay: next.minimizeOnPlay ?? current.minimizeOnPlay ?? false,
        usageCounts: next.usageCounts ?? current.usageCounts ?? true,
      };
      return { ...current };
    },
  };
}

/**
 * The mock never opens anything: `open` only checks, like Rust, that the listing is in the
 * catalogue and has a video, then tells `onOpened` (tests) which id would have been opened.
 */
function createMockVideo(
  load: () => Promise<unknown>,
  settings: SettingsBridge,
  onOpened?: (youtubeId: string) => void,
): VideoBridge {
  async function videoIdOf(listingId: string): Promise<string> {
    const envelope = (await load()) as { payload?: unknown } | null;
    const catalogue = validateCatalogue(envelope?.payload);
    const listing = catalogue.listings.find((item) => item.id === listingId);
    if (!listing) throw new Error("That mod is not in the mods list.");
    if (!listing.video) throw new Error("That mod has no video.");
    return listing.video.youtubeId;
  }
  return {
    async open(listingId) {
      onOpened?.(await videoIdOf(listingId));
    },
    async embedId(listingId) {
      if (!(await settings.get()).videoInApp) {
        throw new Error("Playing videos in Redline is turned off in Settings.");
      }
      return videoIdOf(listingId);
    },
  };
}

const GIB = 1024 * 1024 * 1024;

// A cache over the 10 GB line, so a browser preview shows the clean-up notice.
function createMockCache(): CacheBridge {
  const thresholdBytes = 10 * GIB;
  let status: CacheStatus = {
    available: true,
    totalBytes: 11.4 * GIB,
    reclaimableBytes: 8.6 * GIB,
    entryCount: 14,
    reclaimableCount: 11,
    thresholdBytes,
    overThreshold: true,
  };
  return {
    async status() {
      return { ...status };
    },
    async clean(): Promise<CleanCacheResult> {
      if (status.reclaimableCount === 0) return { outcome: "nothingToClean" };
      const freedBytes = status.reclaimableBytes;
      const removedCount = status.reclaimableCount;
      status = {
        ...status,
        totalBytes: status.totalBytes - freedBytes,
        reclaimableBytes: 0,
        entryCount: status.entryCount - removedCount,
        reclaimableCount: 0,
        overThreshold: false,
      };
      return { outcome: "cleaned", freedBytes, removedCount, status: { ...status } };
    },
  };
}

const MOCK_LAUNCH_OPTIONS = 'WINEDLLOVERRIDES="version=n,b;dxgi=n,b" %command%';
const MOCK_LINUX_PREFIX =
  "/home/player/.local/share/Steam/steamapps/compatdata/5266200/pfx";
const MOCK_LINUX_DATA_DIR = `${MOCK_LINUX_PREFIX}/drive_c/users/steamuser/AppData/LocalLow/FlipSwitch Games/War of the Worlds`;
const MOCK_LINUX_WINDOWS_PATH =
  "C:\\users\\steamuser\\AppData\\LocalLow\\FlipSwitch Games\\War of the Worlds";

/**
 * The Linux calls. On the Windows stand-in the layout is `unsupported`, as the real one answers
 * on Windows; the Linux stand-in finds a Steam and Proton install unless told another status.
 */
function createMockLinux(
  platform: "linux" | "windows",
  status: LinuxLayoutStatus,
  winePrefixPicks: WinePrefixPickResult[],
): LinuxBridge {
  const picks = [...winePrefixPicks];
  const empty: LinuxLayout = {
    status: "unsupported",
    gameFolder: null,
    source: null,
    build: null,
    prefix: null,
    dataDir: null,
    windowsPath: null,
    launchOptions: MOCK_LAUNCH_OPTIONS,
  };
  const gameFolder =
    "/home/player/.local/share/Steam/steamapps/common/The War of the Worlds Red Horizon";

  return {
    async detectLayout(): Promise<LinuxLayout> {
      if (platform !== "linux") return { ...empty };
      const found = status === "found";
      return {
        status,
        gameFolder: status === "noGame" ? null : gameFolder,
        source: status === "noGame" ? null : "steam",
        build: status === "noGame" ? null : 27174492,
        prefix: found || status === "neverRun" ? MOCK_LINUX_PREFIX : null,
        dataDir: found ? MOCK_LINUX_DATA_DIR : null,
        windowsPath: found ? MOCK_LINUX_WINDOWS_PATH : null,
        launchOptions: MOCK_LAUNCH_OPTIONS,
      };
    },
    async pickWinePrefix(): Promise<WinePrefixPickResult> {
      if (platform !== "linux") throw "Choosing a Wine prefix is only needed on Linux.";
      return (
        picks.shift() ?? {
          outcome: "found",
          prefix: MOCK_LINUX_PREFIX,
          dataDir: MOCK_LINUX_DATA_DIR,
          windowsPath: MOCK_LINUX_WINDOWS_PATH,
        }
      );
    },
    async whereThingsAre(): Promise<WhereThingsAre> {
      const linux = platform === "linux";
      return {
        gameFolder: linux ? gameFolder : null,
        modsFolder: linux ? `${MOCK_LINUX_DATA_DIR}/Mods` : null,
        redlineConfigFolder: linux ? "/home/player/.config/redline" : null,
        redlineDataFolder: linux ? "/home/player/.local/share/redline" : null,
        windowsPath: linux ? MOCK_LINUX_WINDOWS_PATH : null,
        launchOptions: MOCK_LAUNCH_OPTIONS,
      };
    },
  };
}

const mockUpdater: UpdaterBridge = {
  check: async () => ({ state: "upToDate" }),
  download: async () => ({ outcome: "unavailable" }),
  restartToInstall: async () => {},
  onProgress: () => () => {},
  onReady: () => () => {},
};

const MOCK_PNG_DATA_URL =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+X2S0AAAAASUVORK5CYII=";

const MOCK_MP4_BYTES = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
]);

function normalizeQueryTokens(text: string): string[] {
  const cleaned = text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
  if (!cleaned) return [];
  return [...new Set(cleaned.split(" ").filter((token) => token.length >= 2))];
}

const MOCK_LAUNCHER_VERSION = "0.1.0";

const MOCK_PREVIEW_SEED_REPORTS: BugReport[] = [
  {
    id: "mock-redline-1",
    subject: "launcher",
    modId: null,
    launcherVersion: MOCK_LAUNCHER_VERSION,
    version: null,
    gameBuild: 27174492,
    title: "Maximised window overlaps the taskbar slightly",
    description:
      "When clicking the maximise button on a 1080p display, the bottom edge sits a couple of pixels under the taskbar.",
    steps: "1. Open Redline\n2. Click Maximise in the title bar",
    reporterDiscord: null,
    status: "open",
    knownKind: null,
    fixedInVersion: null,
    isGameBug: false,
    notWorkingOnBuild: false,
    creatorReply: null,
    creatorReplyAt: null,
    meTooCount: 2,
    createdAt: "2026-12-14T15:00:00Z",
    updatedAt: "2026-12-14T15:00:00Z",
    attachments: [],
  },
  {
    id: "mock-suggestion-1",
    subject: "suggestion",
    modId: null,
    launcherVersion: MOCK_LAUNCHER_VERSION,
    version: null,
    gameBuild: null,
    title: "Let me sort my installed mods by name",
    description:
      "A sort option on the Library page would make a long list of installed mods easier to scan.",
    steps: "",
    reporterDiscord: null,
    status: "open",
    knownKind: null,
    fixedInVersion: null,
    isGameBug: false,
    notWorkingOnBuild: false,
    creatorReply: null,
    creatorReplyAt: null,
    meTooCount: 4,
    createdAt: "2026-12-15T10:00:00Z",
    updatedAt: "2026-12-15T10:00:00Z",
    attachments: [],
  },
];

/** Reports about the first mod of the preview catalogue, for the creator tools (?creator). */
const MOCK_PREVIEW_MOD_REPORTS: BugReport[] = [
  {
    id: "mock-mod-1",
    title: "Legs sink into the ground on slopes",
    description:
      "On the hill behind the church the front legs go about a metre into the ground. It looks fine on flat streets.",
    steps: "1. Start a new game\n2. Walk to the church\n3. Watch the tripod come down the hill",
    meTooCount: 7,
    createdAt: "2026-12-18T19:20:00Z",
  },
  {
    id: "mock-mod-2",
    title: "Horn plays twice after loading a save",
    description: "After loading a save the horn sound plays two times right after each other.",
    steps: "1. Save while the horn plays\n2. Load that save",
    meTooCount: 1,
    createdAt: "2026-12-21T08:05:00Z",
  },
  {
    id: "mock-mod-3",
    title: "A slider for the horn volume",
    description: "The horn is great, but at night I would like to turn only the horn down a little.",
    steps: "",
    isSuggestion: true,
    meTooCount: 3,
    createdAt: "2026-12-22T17:40:00Z",
  },
].map((report) => ({
  ...report,
  subject: "mod" as const,
  modId: "legacy05.module3-active-26369083",
  launcherVersion: null,
  version: null,
  gameBuild: 27174492,
  reporterDiscord: null,
  status: "open" as const,
  knownKind: null,
  fixedInVersion: null,
  isGameBug: false,
  notWorkingOnBuild: false,
  creatorReply: null,
  creatorReplyAt: null,
  updatedAt: report.createdAt,
  attachments: [],
}));

/** Where a human-check token reached the stand-in (tests only): a new send, or "Verify and send". */
export type MockTokenSource = "report" | "support" | "queued";

interface MockReportsOptions {
  seedReports?: readonly BugReport[];
  /** Items already waiting in the offline queue (tests only). */
  seedQueuedReports?: readonly QueuedBugReport[];
  seedQueuedSupport?: readonly QueuedSupportRequest[];
  onTurnstileToken?: (source: MockTokenSource, token: string | null) => void;
}

function createMockReportsAndSupport(options: MockReportsOptions = {}): {
  reports: ReportsBridge;
  support: SupportBridge;
} {
  const { seedReports = [], onTurnstileToken } = options;
  const reportsList: BugReport[] = seedReports.map((report) => ({
    ...report,
    attachments: report.attachments.map((att) => ({ ...att })),
  }));
  const myReportIds: string[] = [];
  const meTooIds = new Set<string>();
  const flaggedIds = new Set<string>();
  const queuedReports: QueuedBugReport[] = (options.seedQueuedReports ?? []).map((item) => ({ ...item }));
  const queuedSupport: QueuedSupportRequest[] = (options.seedQueuedSupport ?? []).map((item) => ({ ...item }));
  const draftAttachments: DraftAttachment[] = [];
  const publicAttachments = new Map<
    string,
    {
      kind: "image" | "clip";
      fileName: string;
      contentType: string;
      dataUrl: string | null;
      posterDataUrl: string | null;
      clipBytes: Uint8Array | null;
      sanitized: boolean;
    }
  >();

  for (const report of reportsList) {
    for (const att of report.attachments) {
      publicAttachments.set(att.id, {
        kind: att.kind,
        fileName: att.fileName,
        contentType: att.contentType,
        dataUrl: att.kind === "image" ? MOCK_PNG_DATA_URL : null,
        posterDataUrl: att.kind === "clip" && att.posterUrl ? MOCK_PNG_DATA_URL : null,
        clipBytes: att.kind === "clip" && att.sanitized ? MOCK_MP4_BYTES : null,
        sanitized: Boolean(att.sanitized),
      });
    }
  }

  let nextReportSeq = 1;
  let nextSupportSeq = 1;
  let nextDraftSeq = 1;
  let nextAttachmentSeq = 1;

  function cloneReport(report: BugReport): BugReport {
    return {
      ...report,
      attachments: report.attachments.map((att) => ({ ...att })),
    };
  }

  function snapshotQueued(): QueuedSubmissionsSnapshot {
    return {
      reports: queuedReports.map((item) => ({ ...item })),
      support: queuedSupport.map((item) => ({ ...item })),
    };
  }

  /** Turns a queued report into a live one, as the server would once it accepts it. */
  function publishQueuedReport(queued: QueuedBugReport): void {
    const id = `mock-report-${nextReportSeq++}`;
    const nowIso = new Date().toISOString();
    reportsList.unshift({
      id,
      subject: queued.subject,
      modId: queued.modId,
      launcherVersion: queued.launcherVersion,
      version: queued.version,
      gameBuild: queued.gameBuild,
      title: queued.title,
      description: queued.description,
      steps: queued.steps,
      reporterDiscord: queued.reporterDiscord,
      status: "open",
      knownKind: null,
      fixedInVersion: null,
      isGameBug: false,
      notWorkingOnBuild: queued.notWorkingOnBuild,
      creatorReply: null,
      creatorReplyAt: null,
      meTooCount: 0,
      createdAt: queued.createdAt,
      updatedAt: nowIso,
      attachments: [],
    });
    myReportIds.unshift(id);
  }

  /** The most a token may be, as in Rust (`MAX_TURNSTILE_TOKEN_LEN`). */
  const MAX_TOKEN_LENGTH = 2048;
  const TOKEN_REFUSED = "The quick check gave an answer Redline cannot use. Try it again.";

  async function flushOutbox(): Promise<FlushOutboxResult> {
    // Like the real server, the stand-in will not take an item that needs the human check
    // without a token, and a flush carries none: such items stay until "Verify and send".
    let sentReports = 0;
    let sentSupport = 0;
    for (let i = 0; i < queuedReports.length; ) {
      if (queuedReports[i].needsVerification) {
        i += 1;
        continue;
      }
      publishQueuedReport(queuedReports.splice(i, 1)[0]);
      sentReports += 1;
    }
    for (let i = 0; i < queuedSupport.length; ) {
      if (queuedSupport[i].needsVerification) {
        i += 1;
        continue;
      }
      queuedSupport.splice(i, 1);
      sentSupport += 1;
    }
    return {
      sentReports,
      sentSupport,
      remainingReports: queuedReports.map((item) => ({ ...item })),
      remainingSupport: queuedSupport.map((item) => ({ ...item })),
    };
  }

  async function sendQueued(queueId: string, turnstileToken: string): Promise<SendQueuedResult> {
    const refused = (message: string): SendQueuedResult => ({
      outcome: "failed",
      message,
      retryAfterSecs: null,
      snapshot: snapshotQueued(),
    });
    const token = typeof turnstileToken === "string" ? turnstileToken.trim() : "";
    if (token.length === 0) return refused("Finish the quick check first.");
    if (token.length > MAX_TOKEN_LENGTH) return refused(TOKEN_REFUSED);

    const reportIdx = queuedReports.findIndex((item) => item.queueId === queueId);
    const supportIdx = queuedSupport.findIndex((item) => item.queueId === queueId);
    if (reportIdx < 0 && supportIdx < 0) {
      return refused("This item is no longer waiting to send.");
    }
    onTurnstileToken?.("queued", token);
    if (reportIdx >= 0) {
      publishQueuedReport(queuedReports.splice(reportIdx, 1)[0]);
    } else {
      queuedSupport.splice(supportIdx, 1);
    }
    return { outcome: "sent", message: null, retryAfterSecs: null, snapshot: snapshotQueued() };
  }

  async function cancelQueued(queueId: string): Promise<QueuedSubmissionsSnapshot> {
    const reportIdx = queuedReports.findIndex((item) => item.queueId === queueId);
    if (reportIdx >= 0) queuedReports.splice(reportIdx, 1);
    const supportIdx = queuedSupport.findIndex((item) => item.queueId === queueId);
    if (supportIdx >= 0) queuedSupport.splice(supportIdx, 1);
    return snapshotQueued();
  }

  const reports: ReportsBridge = {
    async list(filter?: ListReportsFilter): Promise<PagedBugReports> {
      const page = Math.max(1, filter?.page ?? 1);
      const pageSize = Math.min(50, Math.max(1, filter?.pageSize ?? 50));
      const includeGameBugs = Boolean(filter?.includeGameBugs);
      const sort = filter?.sort ?? "newest";

      let items = reportsList.filter((report) => {
        if (!includeGameBugs && report.isGameBug) return false;
        if (filter?.subject && report.subject !== filter.subject) return false;
        if (filter?.suggestionsOnly && report.subject !== "suggestion" && !report.isSuggestion) {
          return false;
        }
        if (filter?.modId && (report.subject !== "mod" || report.modId !== filter.modId)) {
          return false;
        }
        if (!filter?.modId && filter?.modIds) {
          if (
            filter.modIds.length === 0 ||
            report.subject !== "mod" ||
            report.modId === null ||
            !filter.modIds.includes(report.modId)
          ) {
            return false;
          }
        }
        if (filter?.status && report.status !== filter.status) return false;
        return true;
      });

      items = [...items].sort((a, b) => {
        if (sort === "oldest") return a.createdAt.localeCompare(b.createdAt);
        if (sort === "me_too") {
          if (b.meTooCount !== a.meTooCount) return b.meTooCount - a.meTooCount;
          return b.createdAt.localeCompare(a.createdAt);
        }
        return b.createdAt.localeCompare(a.createdAt);
      });

      const total = items.length;
      const start = (page - 1) * pageSize;
      return {
        items: items.slice(start, start + pageSize).map(cloneReport),
        total,
        page,
        pageSize,
        offline: false,
      };
    },

    async counts(): Promise<ReportCountsRecord> {
      const counts: ReportCountsRecord = {};
      for (const report of reportsList) {
        if (report.isGameBug || report.isSuggestion) continue;
        if (report.subject !== "mod" || !report.modId) continue;
        if (report.status === "open" || report.status === "known") {
          counts[report.modId] = (counts[report.modId] ?? 0) + 1;
        }
      }
      return counts;
    },

    async findSimilar(
      target: SimilarReportsTarget,
      query: string,
      limit = 5,
    ): Promise<SimilarBugReport[]> {
      const normalized = query
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
      if (normalized.length < 2) return [];
      const tokens = normalizeQueryTokens(normalized);
      const scored: Array<{ score: number; report: BugReport }> = [];

      for (const report of reportsList) {
        if (target.subject === "launcher") {
          if (report.subject !== "launcher") continue;
        } else {
          if (report.subject !== "mod" || report.modId !== target.modId) continue;
        }
        if (report.status !== "open" && report.status !== "known") continue;
        const normTitle = report.title.toLowerCase();
        const normDesc = report.description.toLowerCase();
        let score = 0;
        if (normTitle.includes(normalized)) score += 5;
        if (normDesc.includes(normalized)) score += 2;
        for (const token of tokens) {
          if (normTitle.includes(token)) score += 2;
          if (normDesc.includes(token)) score += 1;
        }
        if (score > 0) scored.push({ score, report });
      }

      scored.sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        if (b.report.meTooCount !== a.report.meTooCount) {
          return b.report.meTooCount - a.report.meTooCount;
        }
        return b.report.createdAt.localeCompare(a.report.createdAt);
      });

      return scored.slice(0, Math.min(10, Math.max(1, limit))).map(({ report }) => ({
        id: report.id,
        title: report.title,
        status: report.status,
        meTooCount: report.meTooCount,
        createdAt: report.createdAt,
      }));
    },

    async myReports(): Promise<MyReportsSnapshot> {
      const byId = new Map(reportsList.map((report) => [report.id, report]));
      const reports: BugReport[] = [];
      for (const id of myReportIds) {
        const found = byId.get(id);
        if (found) reports.push(cloneReport(found));
      }
      return {
        reports,
        queued: queuedReports.map((item) => ({ ...item })),
        meTooIds: [...meTooIds],
        flaggedIds: [...flaggedIds],
        offline: false,
      };
    },

    async pickAttachments(kind: "image" | "clip"): Promise<PickAttachmentsResult> {
      const existingOfKind = draftAttachments.filter((item) => item.kind === kind).length;
      if (kind === "image" && existingOfKind >= 4) {
        return {
          attachments: draftAttachments.map((item) => ({ ...item })),
          rejectedReason: "You can attach at most 4 screenshots per report.",
        };
      }
      if (kind === "clip" && existingOfKind >= 1) {
        return {
          attachments: draftAttachments.map((item) => ({ ...item })),
          rejectedReason: "You can attach at most 1 clip per report.",
        };
      }
      const seq = nextDraftSeq++;
      const draft: DraftAttachment =
        kind === "image"
          ? {
              id: `draft-${seq}`,
              kind: "image",
              fileName: `screenshot-${seq}.png`,
              contentType: "image/png",
              sizeBytes: 68,
              previewDataUrl: MOCK_PNG_DATA_URL,
            }
          : {
              id: `draft-${seq}`,
              kind: "clip",
              fileName: `clip-${seq}.mp4`,
              contentType: "video/mp4",
              sizeBytes: 1024,
              previewDataUrl: null,
            };
      draftAttachments.push(draft);
      return {
        attachments: draftAttachments.map((item) => ({ ...item })),
        rejectedReason: null,
      };
    },

    async removeDraftAttachment(attachmentId: string): Promise<DraftAttachment[]> {
      const idx = draftAttachments.findIndex((item) => item.id === attachmentId);
      if (idx >= 0) draftAttachments.splice(idx, 1);
      return draftAttachments.map((item) => ({ ...item }));
    },

    async clearDraftAttachments(): Promise<void> {
      draftAttachments.length = 0;
    },

    async prepareRecentLog(): Promise<PreparedLogSummary> {
      const previewText =
        "Mono path[0] = 'C:/Users/<user>/AppData/LocalLow/FlipSwitch Games/War of the Worlds'\n" +
        "Steam session initialized for <steam-id>\n";
      return {
        available: true,
        fileName: "Player.log",
        sizeBytes: previewText.length,
        lineCount: 2,
        truncated: false,
        redactions: { usernames: 1, steamIds: 1, emails: 0, ips: 0 },
        previewText,
      };
    },

    async prepareLauncherLog(): Promise<PreparedLogSummary> {
      const previewText =
        `2026-12-14T17:30:00Z [INFO] action=startup version=${MOCK_LAUNCHER_VERSION}\n` +
        "2026-12-14T17:30:02Z [INFO] action=catalogue_refresh outcome=live number=3\n";
      return {
        available: true,
        fileName: "redline.log",
        sizeBytes: previewText.length,
        lineCount: 2,
        truncated: false,
        redactions: { usernames: 0, steamIds: 0, emails: 0, ips: 0 },
        previewText,
      };
    },

    async launcherVersion(): Promise<string> {
      return MOCK_LAUNCHER_VERSION;
    },

    async submit(input: SubmitBugReportInput): Promise<SubmitBugReportResult> {
      const title = input.title.trim();
      const description = input.description.trim();
      const subject = input.subject ?? "mod";
      if (subject === "mod") {
        if (!input.modId?.trim()) {
          return { outcome: "failed", message: "Choose a mod before sending.", requestId: null };
        }
        if (input.launcherVersion?.trim()) {
          return {
            outcome: "failed",
            message: "A mod report cannot include a launcher version.",
            requestId: null,
          };
        }
        if (input.gameBuild === null || input.gameBuild <= 0) {
          return {
            outcome: "failed",
            message: "Enter a valid game build number before sending.",
            requestId: null,
          };
        }
      } else {
        if (input.modId?.trim()) {
          return {
            outcome: "failed",
            message:
              subject === "suggestion"
                ? "A suggestion cannot name a mod."
                : "A Redline report cannot name a mod.",
            requestId: null,
          };
        }
      }
      if (title.length < 5 || title.length > 160) {
        return {
          outcome: "failed",
          message: "Title must be 5 to 160 characters.",
          requestId: null,
        };
      }
      if (description.length < 10 || description.length > 8000) {
        return {
          outcome: "failed",
          message: "Description must be 10 to 8000 characters.",
          requestId: null,
        };
      }

      if ((input.turnstileToken ?? "").trim().length > MAX_TOKEN_LENGTH) {
        return { outcome: "failed", message: TOKEN_REFUSED, requestId: null };
      }
      onTurnstileToken?.("report", input.turnstileToken?.trim() || null);
      const id = `mock-report-${nextReportSeq++}`;
      const createdAt = new Date().toISOString();
      const attached: PublicReportAttachment[] = [];

      for (const draftId of input.attachmentIds) {
        const draft = draftAttachments.find((item) => item.id === draftId);
        if (!draft) continue;
        const attId = `mock-att-${nextAttachmentSeq++}`;
        const posterUrl = draft.kind === "clip" ? `/attachments/${attId}/poster` : null;
        attached.push({
          id: attId,
          kind: draft.kind,
          fileName: draft.fileName,
          contentType: draft.contentType,
          sizeBytes: draft.sizeBytes,
          url: `/attachments/${attId}`,
          sanitized: true,
          posterUrl,
        });
        publicAttachments.set(attId, {
          kind: draft.kind,
          fileName: draft.fileName,
          contentType: draft.contentType,
          dataUrl: draft.previewDataUrl,
          posterDataUrl: draft.kind === "clip" ? MOCK_PNG_DATA_URL : null,
          clipBytes: draft.kind === "clip" ? MOCK_MP4_BYTES : null,
          sanitized: true,
        });
      }

      // Consume submitted draft attachments.
      for (let i = draftAttachments.length - 1; i >= 0; i -= 1) {
        if (input.attachmentIds.includes(draftAttachments[i].id)) {
          draftAttachments.splice(i, 1);
        }
      }

      const isSuggestion = subject === "mod" && Boolean(input.isSuggestion);
      reportsList.unshift({
        id,
        subject,
        modId: subject === "mod" ? (input.modId?.trim() ?? null) : null,
        launcherVersion:
          subject !== "mod"
            ? (input.launcherVersion?.trim() || MOCK_LAUNCHER_VERSION)
            : null,
        version: subject === "mod" ? (input.version?.trim() || null) : null,
        gameBuild: subject === "suggestion" ? null : input.gameBuild,
        title,
        description,
        steps: subject === "suggestion" || isSuggestion ? "" : input.steps.trim(),
        reporterDiscord: input.reporterDiscord?.trim() || null,
        status: "open",
        knownKind: null,
        fixedInVersion: null,
        isGameBug: false,
        isSuggestion,
        notWorkingOnBuild:
          subject === "mod" && !isSuggestion ? Boolean(input.notWorkingOnBuild) : false,
        creatorReply: null,
        creatorReplyAt: null,
        meTooCount: 0,
        createdAt,
        updatedAt: createdAt,
        attachments: attached,
      });

      myReportIds.unshift(id);
      if (myReportIds.length > 100) myReportIds.length = 100;

      return { outcome: "submitted", id, status: "open", createdAt };
    },

    async meToo(reportId: string): Promise<MeTooResult> {
      const target = reportsList.find((report) => report.id === reportId);
      if (!target) {
        throw new Error("Report not found.");
      }
      const alreadyCounted = meTooIds.has(reportId);
      if (!alreadyCounted) {
        meTooIds.add(reportId);
        target.meTooCount += 1;
      }
      return {
        reportId,
        meTooCount: target.meTooCount,
        alreadyCounted,
      };
    },

    async flag(reportId: string, reason: string): Promise<FlagReportResult> {
      const trimmed = reason.trim();
      if (trimmed.length < 1 || trimmed.length > 500) {
        return {
          outcome: "failed",
          message: "Describe briefly why this post should be reviewed.",
        };
      }
      const target = reportsList.find((report) => report.id === reportId);
      if (!target) {
        return { outcome: "failed", message: "Report not found." };
      }
      flaggedIds.add(reportId);
      return { outcome: "flagged" };
    },

    async getAttachmentPreview(attachmentId: string): Promise<AttachmentPreviewResult | null> {
      const stored = publicAttachments.get(attachmentId);
      if (!stored || stored.kind !== "image" || !stored.dataUrl) return null;
      return { contentType: stored.contentType, dataUrl: stored.dataUrl };
    },

    async loadAttachmentPoster(attachmentId: string): Promise<AttachmentPreviewResult | null> {
      const stored = publicAttachments.get(attachmentId);
      if (!stored || stored.kind !== "clip" || !stored.posterDataUrl) return null;
      return { contentType: "image/png", dataUrl: stored.posterDataUrl };
    },

    async loadClip(attachmentId: string): Promise<ClipMediaResult | null> {
      const stored = publicAttachments.get(attachmentId);
      if (!stored || stored.kind !== "clip" || !stored.sanitized || !stored.clipBytes) return null;
      return {
        mimeType: stored.contentType || "video/mp4",
        bytes: new Uint8Array(stored.clipBytes),
      };
    },

    async saveAttachment(attachmentId: string): Promise<SaveAttachmentResult> {
      const stored = publicAttachments.get(attachmentId);
      if (!stored) {
        return { outcome: "failed", message: "Attachment not found." };
      }
      return { outcome: "saved", fileName: stored.fileName };
    },

    flushOutbox,
    cancelQueued,
    sendQueued,
  };

  const support: SupportBridge = {
    async submit(input: SubmitSupportInput): Promise<SubmitSupportResult> {
      const description = input.description.trim();
      if (description.length < 10 || description.length > 5000) {
        return {
          outcome: "failed",
          message: "Description must be 10 to 5000 characters.",
          requestId: null,
        };
      }
      if ((input.turnstileToken ?? "").trim().length > MAX_TOKEN_LENGTH) {
        return { outcome: "failed", message: TOKEN_REFUSED, requestId: null };
      }
      onTurnstileToken?.("support", input.turnstileToken?.trim() || null);
      const id = `mock-support-${nextSupportSeq++}`;
      const createdAt = new Date().toISOString();
      return { outcome: "submitted", id, status: "new", createdAt };
    },

    async listQueued(): Promise<QueuedSupportRequest[]> {
      return queuedSupport.map((item) => ({ ...item }));
    },

    flushOutbox,
    cancelQueued,
    sendQueued,
  };

  return { reports, support };
}

/**
 * A stand-in for the `wotwmods://mod/<id>` link, for tests: `send` plays the part of a link that
 * Rust has checked. Like the real one, a link sent while nobody listens is held for the first
 * listener (a cold start), and each link reaches the listeners once.
 */
export interface MockDeepLinkHub {
  send(modId: string): void;
  readonly bridge: DeepLinkBridge;
}

export function createMockDeepLinkHub(): MockDeepLinkHub {
  const listeners = new Set<(modId: string) => void>();
  let held: string | null = null;
  function send(modId: string): void {
    if (listeners.size === 0) {
      held = modId;
      return;
    }
    for (const listener of [...listeners]) listener(modId);
  }
  return {
    send,
    bridge: {
      onOpenMod(listener) {
        listeners.add(listener);
        if (held !== null) {
          const waiting = held;
          held = null;
          listener(waiting);
        }
        return () => {
          listeners.delete(listener);
        };
      },
    },
  };
}

export function createMockAccount(options?: {
  initialAccount?: PlayerAccount | null;
  onDismissPrompt?: () => void;
}): AccountBridge {
  let session: PlayerAccount | null = options?.initialAccount ?? null;
  let syncData: CloudSyncData = {
    favourites: [],
    loadouts: [],
    preferences: {},
    version: 0,
    updatedAt: null,
  };
  let playerReports: PlayerReportSummary[] = [];
  const supportThreads = new Map<string, SupportThreadDetail>();
  const authListeners = new Set<(code: string) => void>();
  let signInWaiting = false;
  let nextMsgSeq = 1;

  function requireSignedIn(): PlayerAccount {
    if (!session) {
      throw new Error("Sign in with Discord first to continue.");
    }
    return session;
  }

  return {
    async getSession(): Promise<PlayerAccount | null> {
      return session ? { ...session, roles: { ...session.roles } } : null;
    },
    async startDiscordLogin(): Promise<StartLoginResult> {
      signInWaiting = true;
      return {
        authorizeUrl: "https://discord.com/oauth2/authorize?client_id=mock&state=mock",
        expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      };
    },
    async cancelLogin(): Promise<void> {
      signInWaiting = false;
    },
    async completeLogin(code: string): Promise<PlayerAccount> {
      const trimmed = code.trim();
      if (trimmed.length < 8) {
        throw new Error("Enter a valid sign-in code from your browser.");
      }
      if (!signInWaiting) {
        throw new Error("Click Sign in with Discord first, then paste the code your browser shows.");
      }
      signInWaiting = false;
      session = {
        id: "mock-player-1",
        discordId: "100000000000000001",
        displayName: "RedlinePilot",
        avatarUrl: null,
        roles: { creator: false, admin: false },
        createdAt: new Date().toISOString(),
      };
      options?.onDismissPrompt?.();
      return { ...session, roles: { ...session.roles } };
    },
    async logout(): Promise<void> {
      session = null;
    },
    async dismissPrompt(): Promise<void> {
      options?.onDismissPrompt?.();
    },
    onAuthCode(listener: (code: string) => void): () => void {
      authListeners.add(listener);
      return () => {
        authListeners.delete(listener);
      };
    },
    async readyAuthDeepLink(): Promise<boolean> {
      return false;
    },
    async pullSync(): Promise<CloudSyncData> {
      requireSignedIn();
      return {
        ...syncData,
        favourites: [...syncData.favourites],
        loadouts: syncData.loadouts.map((l) => ({ ...l, enabledModIds: [...l.enabledModIds] })),
        preferences: { ...syncData.preferences },
      };
    },
    async pushSync(payload: CloudSyncPushPayload): Promise<CloudSyncData> {
      requireSignedIn();
      syncData = {
        favourites: [...new Set(payload.favourites)],
        loadouts: payload.loadouts.map((l) => ({ ...l, enabledModIds: [...l.enabledModIds] })),
        preferences: { ...payload.preferences },
        version: syncData.version + 1,
        updatedAt: new Date().toISOString(),
      };
      return {
        ...syncData,
        favourites: [...syncData.favourites],
        loadouts: syncData.loadouts.map((l) => ({ ...l, enabledModIds: [...l.enabledModIds] })),
        preferences: { ...syncData.preferences },
      };
    },
    async listReports(): Promise<PlayerReportSummary[]> {
      requireSignedIn();
      return playerReports.map((r) => ({ ...r }));
    },
    async editReport(reportId: string, patch: EditReportInput): Promise<PlayerReportSummary> {
      const acct = requireSignedIn();
      const idx = playerReports.findIndex((r) => r.id === reportId);
      const nowIso = new Date().toISOString();
      if (idx < 0) {
        const synthesized: PlayerReportSummary = {
          id: reportId,
          subject: "mod",
          modId: null,
          version: null,
          launcherVersion: null,
          gameBuild: null,
          title: patch.title ?? "Updated report",
          description: patch.description ?? "Updated description",
          steps: patch.steps ?? "",
          status: "open",
          knownKind: null,
          fixedInVersion: null,
          showAuthorName: Boolean(patch.showAuthorName),
          isSuggestion: Boolean(patch.isSuggestion),
          authorDisplayName: patch.showAuthorName ? acct.displayName : null,
          creatorReply: null,
          creatorReplyAt: null,
          adminReply: null,
          adminReplyAt: null,
          meTooCount: 0,
          editedAt: nowIso,
          createdAt: nowIso,
          updatedAt: nowIso,
          canEdit: true,
        };
        playerReports = [synthesized, ...playerReports];
        return { ...synthesized };
      }
      const prev = playerReports[idx];
      if (!prev.canEdit) {
        throw new Error("Closed reports can no longer be edited.");
      }
      const nextShow = patch.showAuthorName ?? prev.showAuthorName;
      const updated: PlayerReportSummary = {
        ...prev,
        title: patch.title ?? prev.title,
        description: patch.description ?? prev.description,
        steps: patch.steps ?? prev.steps,
        showAuthorName: nextShow,
        isSuggestion: patch.isSuggestion ?? prev.isSuggestion,
        authorDisplayName: nextShow ? acct.displayName : null,
        editedAt: nowIso,
        updatedAt: nowIso,
      };
      playerReports[idx] = updated;
      return { ...updated };
    },
    async deleteReport(reportId: string): Promise<void> {
      requireSignedIn();
      playerReports = playerReports.filter((r) => r.id !== reportId);
    },
    async listSupport(): Promise<PlayerSupportSummary[]> {
      requireSignedIn();
      return Array.from(supportThreads.values()).map(({ ticket, messages }) => {
        const last = messages[messages.length - 1] ?? null;
        return {
          id: ticket.id,
          topic: ticket.topic,
          subject: ticket.subject,
          description: ticket.description,
          status: ticket.status,
          createdAt: ticket.createdAt,
          updatedAt: ticket.updatedAt,
          closedAt: ticket.closedAt,
          messageCount: messages.length,
          lastReplyRole: last ? last.senderRole : null,
          lastReplyAt: last ? last.createdAt : null,
        };
      });
    },
    async getSupportThread(ticketId: string): Promise<SupportThreadDetail> {
      requireSignedIn();
      const found = supportThreads.get(ticketId);
      if (!found) {
        throw new Error("Support ticket not found.");
      }
      return {
        ticket: { ...found.ticket },
        messages: found.messages.map((m) => ({ ...m })),
      };
    },
    async replySupport(ticketId: string, body: string): Promise<SupportReplyResult> {
      const acct = requireSignedIn();
      const found = supportThreads.get(ticketId);
      if (!found) {
        throw new Error("Support ticket not found.");
      }
      if (found.ticket.status === "closed") {
        throw new Error("This support ticket is closed and cannot receive new replies.");
      }
      const trimmed = body.trim();
      if (!trimmed) {
        throw new Error("Write a reply before sending.");
      }
      const nowIso = new Date().toISOString();
      const message = {
        id: `mock-msg-${nextMsgSeq++}`,
        senderRole: "player" as const,
        senderName: acct.displayName,
        body: trimmed,
        createdAt: nowIso,
      };
      const nextStatus = found.ticket.status === "answered" ? "new" : found.ticket.status;
      found.messages.push(message);
      found.ticket = { ...found.ticket, status: nextStatus, updatedAt: nowIso };
      return { message, status: nextStatus };
    },
  };
}

export function createMockBridge(
  load: () => Promise<unknown>,
  options?: {
    /** Plays the `wotwmods://` link (tests only); without it no link ever arrives. */
    deepLink?: MockDeepLinkHub;
    addons?: MockAddonOptions;
    seedReports?: readonly BugReport[];
    /** Items already waiting in the offline queue (tests only). */
    seedQueuedReports?: readonly QueuedBugReport[];
    seedQueuedSupport?: readonly QueuedSupportRequest[];
    /** Called with each human-check token the stand-in is given (tests only). */
    onTurnstileToken?: (source: MockTokenSource, token: string | null) => void;
    /** Called with the video id the default way would have opened (tests only). */
    onVideoOpened?: (youtubeId: string) => void;
    /** Called with the zoom the window would have been set to (tests only). */
    onUiScale?: (factor: number) => void;
    /** Which system the stand-in pretends to be on; Windows unless said otherwise. */
    platform?: "linux" | "windows";
    /** What looking for the game on the Linux stand-in finds (default `found`). */
    linuxStatus?: LinuxLayoutStatus;
    /** Answers the Wine prefix picker gives in turn on the Linux stand-in (default: found). */
    winePrefixPicks?: WinePrefixPickResult[];
    openrh?: MockOpenRhOptions;
    versions?: MockVersionsOptions;
    /** Somebody who is signed in from the start. */
    initialAccount?: PlayerAccount | null;
    /** Creator tools; without it the stand-in's player is no creator. */
    creator?: MockCreatorOptions;
  },
): Bridge {
  const prefs: MockPrefsState = { theme: "dark", intent: null };
  const settings = createMockSettings(prefs);
  const account = createMockAccount({
    initialAccount: options?.initialAccount,
    onDismissPrompt: () => {
      void settings.get().then((cur) => settings.set({ ...cur, accountPromptDismissed: true }));
    },
  });
  const { reports, support } = createMockReportsAndSupport({
    seedReports: options?.seedReports,
    seedQueuedReports: options?.seedQueuedReports,
    seedQueuedSupport: options?.seedQueuedSupport,
    onTurnstileToken: options?.onTurnstileToken,
  });

  const creator = createMockCreator(
    async () => {
      const status = await loadCatalogue();
      if (status.state === "failed") throw new Error(status.reason);
      return status.catalogue;
    },
    options?.creator ?? { displayName: null },
    options?.seedReports,
  );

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
    setup: createMockSetup(load, prefs),
    openrh: createMockOpenRh(options?.openrh),
    linux: createMockLinux(
      options?.platform ?? "windows",
      options?.linuxStatus ?? "found",
      options?.winePrefixPicks ?? [],
    ),
    settings,
    video: createMockVideo(load, settings, options?.onVideoOpened),
    cache: createMockCache(),
    updater: mockUpdater,
    favourites: createMockFavourites(),
    mods: createMockMods(load, options?.addons),
    versions: createMockVersions(options?.versions),
    reports,
    support,
    window: createTabWindow(options?.onUiScale),
    deepLink: options?.deepLink?.bridge ?? { onOpenMod: () => () => {} },
    catalogue: loadCatalogue,
    refreshCatalogue: loadCatalogue,
    downloadCounts: async () => ({}),
    metrics: {
      pingLauncherOpen: async () => {},
      pingFeature: async (feature) => console.debug("counted:", feature),
      pingModView: async () => {},
    },
    account: {
      ...account,
      async logout() {
        await creator.lock();
        await account.logout();
      },
    },
    creator,
  };
}

async function loadFixture(): Promise<unknown> {
  // Real-only developer browse catalogue (Project 05 Revive alone; no made-up mods).
  const response = await fetch("/fixtures/catalogue/dev-browse.json");
  if (!response.ok) throw new Error(`The server answered ${response.status}.`);
  return response.json();
}

// In a plain browser, ?platform=linux shows the Linux screens (add &linux=neverRun, noPrefix or
// noGame for the others); without it the stand-in is Windows.
const previewParams =
  typeof window === "undefined" ? new URLSearchParams() : new URLSearchParams(window.location.search);
const previewStatus = previewParams.get("linux");

/**
 * ?creator shows creator tools for the maker of the first mod. Its value is a list of states:
 * trusted, donation, off, terms, conflict, lock (the session ends at the first
 * save), badfile (a new version fails its checks), waiting (an edit waits already). For example
 * ?creator=trusted,conflict. ?creator=admin is an admin who made no mod. The code for a new version is 123456.
 */
/**
 * ?openrh=on, off, conflict, twoLoaders, unchecked, running or fresh shows the page with OpenRH in
 * the game folder. Without it OpenRH is not there and the page only tells what is coming.
 */
const OPENRH_STATES = [
  "on", "off", "missing", "conflict", "twoLoaders", "unchecked", "running", "fresh",
] as const;
const previewOpenRh =
  OPENRH_STATES.find((state) => state === previewParams.get("openrh")) ?? "missing";

function previewCreator(value: string | null): MockCreatorOptions | undefined {
  if (value === null) return undefined;
  const states = new Set(value.split(","));
  return {
    displayName: states.has("admin") ? null : "first",
    admin: states.has("admin"),
    trusted: states.has("trusted"),
    canSetDonationLink: states.has("donation"),
    off: states.has("off"),
    termsMissing: states.has("terms"),
    conflict: states.has("conflict"),
    lockOnSave: states.has("lock"),
    failCheck: states.has("badfile"),
    waitingEdit: states.has("waiting"),
  };
}

/** ?versions shows kept game versions; ?versions=waiting has a Steam update waiting too. */
const previewVersions = previewParams.get("versions");

/**
 * ?openrhListing puts OpenRH 0.3.1 into the mods list, with ?openrhListing=on or =off also Redline's
 * own copy of 0.3.0. Together with ?openrh this shows the page's Get, Switch on and Update. The
 * first mod then recommends OpenRH, so installing it asks "Runs better with OpenRH"; with
 * ?openrhPart also it does so through a hidden part of its own, as 05 Revive does.
 */
const previewOpenRhListing = previewParams.get("openrhListing");

async function loadPreview(): Promise<unknown> {
  const file = (await loadFixture()) as { payload: { listings: CatalogueListing[] } };
  if (previewOpenRhListing === null) return file;
  const [listing] = file.payload.listings;
  const openrh: CatalogueListing = {
    ...listing,
    id: "openrh",
    kind: "overlay",
    title: "OpenRH",
    screenshots: [],
    // With ?addons=lost the installed version is still in the list, so its copy can come back.
    versions: listing.versions.slice(0, 1).map((version) => ({
      ...version,
      version: previewParams.get("addons")?.includes("lost") ? "0.3.0" : "0.3.1",
    })),
  };
  const first = file.payload.listings.find((item) => item.kind === "mod" && !item.packOnly);
  const listings = file.payload.listings.map((item) =>
    item === first
      ? {
          ...item,
          dependencies: [{ listingId: previewParams.has("openrhPart") ? "preview.part" : "openrh", required: false }],
        }
      : item,
  );
  const part: CatalogueListing = {
    ...openrh,
    id: "preview.part",
    title: `${first?.title ?? "A mod"} (OpenRH part)`,
    packOnly: true,
    dependencies: [{ listingId: "openrh", required: true }],
  };
  return { ...file, payload: { ...file.payload, listings: [...listings, openrh, part] } };
}

const previewCreatorOptions = previewCreator(previewParams.get("creator"));

export const mockBridge: Bridge = createMockBridge(loadPreview, {
  seedReports: previewCreatorOptions
    ? [...MOCK_PREVIEW_MOD_REPORTS, ...MOCK_PREVIEW_SEED_REPORTS]
    : MOCK_PREVIEW_SEED_REPORTS,
  creator: previewCreatorOptions,
  initialAccount: previewCreatorOptions
    ? {
        id: "mock-player-1",
        discordId: "100000000000000001",
        displayName: "RedlinePilot",
        avatarUrl: null,
        roles: { creator: !previewCreatorOptions.admin, admin: previewCreatorOptions.admin === true },
        createdAt: "2026-12-01T00:00:00Z",
      }
    : null,
  openrh: { state: previewOpenRh },
  addons: {
    ...Object.fromEntries(
      (previewParams.get("addons") ?? "").split(",").map((name) => [name, true]),
    ),
    openrh:
      previewOpenRhListing === "on" || previewOpenRhListing === "off"
        ? previewOpenRhListing
        : undefined,
  },
  platform: previewParams.get("platform") === "linux" ? "linux" : "windows",
  linuxStatus:
    previewStatus === "neverRun" || previewStatus === "noPrefix" || previewStatus === "noGame"
      ? previewStatus
      : "found",
  versions: {
    kept: previewVersions === null ? [] : MOCK_KEPT_VERSIONS,
    updateWaiting: previewVersions === "waiting",
    supported: previewParams.get("platform") !== "linux",
    stepMs: 300,
  },
});
