import { countUse, sendCountsTo, type Feature } from "@/count-use";
import { isBrokenOn } from "@/catalogue/broken-builds";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Compass, Home, LayoutGrid, MessageSquare, SquareTerminal } from "lucide-react";
import { bridge } from "@/bridge";
import type {
  BugReport,
  CloudLoadout,
  EditReportInput,
  CacheStatus,
  CatalogueStatus,
  DefenderChoice,
  DefenderExceptionTarget,
  DefenderPreference,
  DownloadCountsRecord,
  GameFolderDetection,
  InstalledModsSnapshot,
  InstallProgressEvent,
  LauncherSettings,
  LauncherTheme,
  LauncherUpdateStatus,
  LinuxLayout,
  ModActionResult,
  MyReportsSnapshot,
  OverlayActionResult,
  PausedDownloadInfo,
  QueuedSupportRequest,
  ReportCountsRecord,
  ReportSubject,
  SendQueuedResult,
  SetupSnapshot,
  SimilarReportsTarget,
  UpdatePreferences,
} from "@/bridge/types";
import {
  findDependentsOf,
  planPackRequiredDependencies,
  planRecommendedWith,
  planRequiredDependencies,
  switchOffWithDependents,
  type RequiredDependencyPlan,
} from "@/catalogue/dependencies";
import {
  hiddenPartsLeftBehind,
  isCoveredHiddenPart,
  isHiddenPart,
} from "@/catalogue/hidden-parts";
import type { InstalledItem } from "@/catalogue/installed-match";
import type { CreatorReport } from "@/bridge/creator";
import type { CatalogueListing } from "@/catalogue/types";
import {
  ExceptionByHand,
  isDefenderBlock,
  UpdateInstallingScreen,
  UpdatePrompt,
} from "@/parts/blocks";
import { Confirm, TickBox } from "@/parts/controls";
import { needsNewerRedline } from "@/catalogue/redline-version";
import { activeNotices, Frame, SetupFrame } from "@/parts/frame";
import type { UiScaleSetting } from "@/lib/ui-scale";
import { useUiScale } from "@/lib/use-ui-scale";
import type { FrameNotice, PageEntry } from "@/parts/frame";
import {
  BrowsePage,
  formatCatalogueAge,
  formatOfflineHoverText,
  isCatalogueExpiredForDownloads,
  isCatalogueStale,
  resolveDeepLink,
  resolveDownloadNumbers,
  resolveListingAvailability,
  resolvePictureUrl,
  sortVersionsNewestFirst,
  type BrowseViewMode,
} from "@/screens/browse";
import {
  defenderNoticeText,
  FirstRunFlow,
  isLinuxLayout,
  showLaunchOptionsNotice,
} from "@/screens/first-run";
import {
  CreatorDialogs,
  AdminReportTools,
  ReportTools,
  YourMods,
  creatorPageParts,
  mergeReport,
  useCreatorTools,
} from "@/screens/creator";
import { HomePage, NewsPage } from "@/screens/home";
import {
  AccountPromoDialog,
  AccountSheet,
  playerReportToBugReport,
  useAccount,
  type ApplyLoadoutResult,
} from "@/screens/account";
import {
  buildEnableChain,
  buildExtrasChain,
  buildInstallChain,
  buildPackInstallChain,
  chainExtraItems,
  chainNeedsDefenderHeadsUp,
  describeClash,
  describeKeptFiles,
  extrasAsked,
  keptFilesOf,
  linkedItemsById,
  loadExtrasAsked,
  loadRememberedNames,
  mergeInstalledItems,
  planHasWork,
  presenceFrom,
  saveExtrasAsked,
  saveRememberedNames,
  updateRememberedNames,
  type InstallChain,
} from "@/screens/install-flow";
import {
  formatBytes,
  ModPage,
  type ModAutoUpdateMode,
  type ModQueuedReason,
} from "@/screens/mod-page";
import {
  buildInstalledModEntries,
  countWaitingUpdates,
  createLocalListingFallback,
  findAffectedInstalledPacks,
  findDisplacedInstalledPacks,
  findPartsToSwitchOffWithDisplaced,
  formatDisplacedPacksNotice,
  hasAutoUpdateMenu,
  hasEnabledMarkedMod,
  localOpenId,
  MyModsPage,
  parseLocalOpenId,
  pickOverlayAutoUpdates,
  resolveAutoUpdate,
  updateWaitsForPlayer,
  resolveInstalledUpdate,
  resolvePackInstalledState,
  resolveShownPacks,
  usesModFileDescription,
  waitingHiddenParts,
} from "@/screens/my-mods";
import {
  readPersistedExpandedStacks,
  ReportDetailPage,
  ReportFormPage,
  ReportsBoardPage,
  resolveReportSubjectTitle,
  toggleExpandedStackKey,
  writePersistedExpandedStacks,
  type ReportScope,
} from "@/screens/reports";
import { isPackagedUpdateReason, PACKAGED_UPDATE_TEXT, SettingsSheet } from "@/screens/settings";
import { OPENRH_LISTING_ID, OpenRhPage, openRhOffer } from "@/screens/openrh";
import { SupportFormPage } from "@/screens/support";
import { playedBuild, selectedKept, useGameVersions, VersionPicker } from "@/screens/versions";

const DEFAULT_UPDATE_PREFS: UpdatePreferences = {
  autoUpdateEnabled: false,
  perModOverrides: {},
  saveVersionWarning: false,
};

sendCountsTo((feature) => void bridge.metrics.pingFeature(feature).catch(() => {}));

const DEFAULT_SETTINGS: LauncherSettings = {
  startPage: "home",
  glassEnabled: true,
  cacheAutoClean: false,
  crashReports: false,
  videoInApp: true,
  uiScale: "auto",
  theme: "dark",
  autoDownloadLauncherUpdates: true,
  skippedUpdateVersion: null,
  minimizeOnPlay: false,
};

const EMPTY_MY_REPORTS: MyReportsSnapshot = {
  reports: [],
  queued: [],
  meTooIds: [],
  flaggedIds: [],
  offline: false,
};

const AUTO_UPDATE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
const LAUNCHER_UPDATE_POLL_MS = 15 * 60 * 1000;
const POST_LAUNCH_POLL_MS = 24_000;

type QueuedModAction =
  | { type: "install"; modId: string; version: string | null; scanWithDefender: boolean }
  | { type: "installPack"; packId: string; partIds: string[]; scanWithDefender: boolean }
  | { type: "remove"; modId: string }
  | { type: "removeMany"; modIds: string[] }
  | { type: "setManyEnabled"; modIds: string[]; enabled: boolean; listingId?: string }
  | { type: "chain"; chain: InstallChain; choice: DefenderChoice; modScan: boolean };

// A chain is a tool, an overlay, or any listing that needs other listings installed first.
type PendingInstallTarget =
  | { kind: "mod"; modId: string; version: string | null }
  | { kind: "pack"; packId: string; partIds: string[] }
  | { kind: "chain"; chain: InstallChain };

type QueuedOfflineDownload =
  | { kind: "mod"; modId: string; version: string | null; reason: ModQueuedReason }
  | { kind: "pack"; packId: string; partIds: string[]; reason: ModQueuedReason }
  | { kind: "chain"; chain: InstallChain; reason: ModQueuedReason };

interface SharedPartConfirmState {
  title: string;
  affectedPackTitles: string[];
  onProceed: () => void;
}

/** One confirmation that names listings: what a dependency needs, or what a switch-off affects. */
interface ListPromptState {
  title: string;
  intro: string;
  items: string[];
  confirmLabel: string;
  onProceed: () => void;
  /** A second way to go on, such as installing without what is only recommended. */
  other?: { label: string; onProceed: () => void };
}

/** The pages whose use is counted. */
const COUNTED_PAGES: Readonly<Record<string, Feature | undefined>> = {
  browse: "browse_page",
  "my-mods": "my_mods_page",
  reports: "reports_page",
  openrh: "openrh_page",
};

/** The id of the notice that a mod runs better with OpenRH; the listing's id follows. */
const EXTRAS_NOTICE = "better-with-openrh:";

/** A plan that installs these and nothing else. */
function planOnly(toInstall: CatalogueListing[]): RequiredDependencyPlan {
  return { toInstall, toEnable: [], missingFromCatalogue: [], onlyInPacks: [] };
}

/** True when OpenRH itself is here and on, and only a mod's own part for it is missing. */
function onlyHiddenParts(plan: RequiredDependencyPlan): boolean {
  return [...plan.toInstall, ...plan.toEnable].every(isHiddenPart);
}

/** Why these can't be installed by this Redline (the catalogue's `needsRedline`). */
function newerRedlineReason(listings: readonly CatalogueListing[]): string {
  const names = listings.map((item) => item.title).join(", ");
  return `${names} ${listings.length === 1 ? "needs" : "need"} a newer Redline. Update Redline first.`;
}

/** What the folder step needs on Linux; Windows answers `unsupported` and the step stays as it was. */
const LINUX_FIRST_RUN = {
  detect: (apply: boolean) => bridge.linux.detectLayout(apply),
  pickPrefix: () => bridge.linux.pickWinePrefix(),
};

const LINUX_WHERE_THINGS_ARE = () => bridge.linux.whereThingsAre();

/** The Defender heads-up for fresh tool and overlay installs (F14). */
interface ExtrasPromptState {
  chain: InstallChain;
}

/** Windows Defender could not check a download: the player decides. */
interface ScanFailedPromptState {
  listingId: string;
  /** Whose kept download goes when the player says no. */
  downloadIds: string[];
  /** Installs without a scan. */
  retry: () => void;
}

interface LowSpacePromptState {
  listingId: string;
  freeBytes: number;
  requiredBytes: number;
  /** Goes ahead anyway; the player's call when less than twice the file's size is free. */
  retry: () => void;
}

function withoutKey<T>(record: Record<string, T>, key: string): Record<string, T> {
  if (!(key in record)) return record;
  const next = { ...record };
  delete next[key];
  return next;
}

/** Adds a sentence to a listing's notice, after what is already there (one notice per page). */
function withNotice(
  notices: Record<string, string>,
  key: string,
  text: string | null,
): Record<string, string> {
  if (!text) return notices;
  return { ...notices, [key]: notices[key] ? `${notices[key]} ${text}` : text };
}

function needsFirstRun(snapshot: SetupSnapshot): boolean {
  return (
    snapshot.termsAcceptedVersion < snapshot.termsVersion ||
    snapshot.game.status !== "ready"
  );
}

function resolveAutoUpdateMode(
  prefs: UpdatePreferences,
  listingId: string,
): ModAutoUpdateMode {
  const override = prefs.perModOverrides[listingId];
  if (override === true) return "always";
  if (override === false) return "never";
  return "global";
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null);
  const [changingFolder, setChangingFolder] = useState(false);
  const [activePage, setActivePage] = useState<string>("home");
  const gameVersions = useGameVersions(bridge.versions);
  const [settingsAtVersions, setSettingsAtVersions] = useState(false);
  const [playError, setPlayError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [catalogueStatus, setCatalogueStatus] = useState<CatalogueStatus | null>(null);
  const [downloadCounts, setDownloadCounts] = useState<DownloadCountsRecord>({});
  const [refreshingCatalogue, setRefreshingCatalogue] = useState(false);
  const [favouritesList, setFavouritesList] = useState<string[]>([]);
  const [viewMode, setViewMode] = useState<BrowseViewMode>("tiles");
  const [openListingId, setOpenListingId] = useState<string | null>(null);
  const [openNewsId, setOpenNewsId] = useState<string | null>(null);

  const [reportCounts, setReportCounts] = useState<ReportCountsRecord>({});
  const [boardReports, setBoardReports] = useState<BugReport[]>([]);
  const [boardLoading, setBoardLoading] = useState(false);
  const [boardOffline, setBoardOffline] = useState(false);
  const [reportScope, setReportScope] = useState<ReportScope>("all");
  const [reportSelectedModId, setReportSelectedModId] = useState<string | null>(null);
  const [myReportsOnly, setMyReportsOnly] = useState(false);
  const [showGameBugs, setShowGameBugs] = useState(false);
  const [myReportsSnapshot, setMyReportsSnapshot] = useState<MyReportsSnapshot>(EMPTY_MY_REPORTS);
  const [queuedSupport, setQueuedSupport] = useState<QueuedSupportRequest[]>([]);
  const [flushingOutbox, setFlushingOutbox] = useState(false);
  const [openReport, setOpenReport] = useState<BugReport | null>(null);
  const [reportFormOpen, setReportFormOpen] = useState(false);
  const [reportFormKey, setReportFormKey] = useState(0);
  const [reportFormInitialModId, setReportFormInitialModId] = useState<string | null>(null);
  const [reportFormInitialKind, setReportFormInitialKind] = useState<"bug" | "suggestion">("bug");
  const [reportFormInitialSubject, setReportFormInitialSubject] =
    useState<ReportSubject>("mod");
  const [launcherVersion, setLauncherVersion] = useState<string>("0.1.0");
  const [reportsRefreshTick, setReportsRefreshTick] = useState(0);
  const [reportsFlashNotice, setReportsFlashNotice] = useState<{
    text: string;
    queued?: boolean;
  } | null>(null);
  const [supportOpen, setSupportOpen] = useState(false);
  // Whether an open form holds typed text: a `wotwmods://` link never discards it (see below).
  const [reportFormDirty, setReportFormDirty] = useState(false);
  const [supportFormDirty, setSupportFormDirty] = useState(false);
  // The link waiting to be acted on (it waits for the catalogue), and the notice it may leave.
  const [linkRequest, setLinkRequest] = useState<{ modId: string; seq: number } | null>(null);
  const [linkNotice, setLinkNotice] = useState<{ id: string; message: string } | null>(null);
  const linkSeqRef = useRef(0);
  const [slotSwitchNotice, setSlotSwitchNotice] = useState<{ id: string; message: string } | null>(
    null,
  );
  const slotSwitchSeqRef = useRef(0);

  const [modsSnapshot, setModsSnapshot] = useState<InstalledModsSnapshot | null>(null);
  const [refreshingMods, setRefreshingMods] = useState(false);
  const [gameFolderFindings, setGameFolderFindings] = useState<GameFolderDetection | null>(null);
  const [linkingOverlayId, setLinkingOverlayId] = useState<string | null>(null);
  const [linkMessage, setLinkMessage] = useState<string | null>(null);
  // What looking for the game on Linux found; null until known, and for good on Windows.
  const [linux, setLinux] = useState<LinuxLayout | null>(null);
  const isLinux = isLinuxLayout(linux);
  useEffect(() => {
    void bridge.linux
      .detectLayout(false)
      .then((layout) => setLinux(isLinuxLayout(layout) ? layout : null))
      .catch(() => setLinux(null));
  }, []);
  const [defenderPref, setDefenderPref] = useState<DefenderPreference>({
    prompted: false,
    enabled: true,
  });
  const [updatePrefs, setUpdatePrefs] = useState<UpdatePreferences>(DEFAULT_UPDATE_PREFS);
  const [confirmAutoUpdateOpen, setConfirmAutoUpdateOpen] = useState(false);
  const [settings, setSettings] = useState<LauncherSettings>(DEFAULT_SETTINGS);
  const [settingsLoaded, setSettingsLoaded] = useState(false);
  const settingsRef = useRef<LauncherSettings>(settings);
  settingsRef.current = settings;
  // Read on its own and first, so the window is not drawn at the wrong size while the rest loads.
  const [uiScaleSetting, setUiScaleSetting] = useState<UiScaleSetting | null>(null);
  useUiScale(uiScaleSetting);
  useEffect(() => {
    void bridge.settings
      .get()
      .then((saved) => {
        setSettings(saved);
        setSettingsLoaded(true);
        setUiScaleSetting((current) => current ?? saved.uiScale);
        if (saved.theme === "light" || saved.theme === "dark") {
          document.documentElement.dataset.theme = saved.theme;
        }
      })
      .catch(() => {
        setSettingsLoaded(true);
        setUiScaleSetting((current) => current ?? "auto");
      });
  }, []);
  const activeTheme: LauncherTheme = settings.theme ?? snapshot?.theme ?? "dark";
  useEffect(() => {
    document.documentElement.dataset.theme = activeTheme;
  }, [activeTheme]);
  const [cacheStatus, setCacheStatus] = useState<CacheStatus | null>(null);
  const [cleaningCache, setCleaningCache] = useState(false);
  const [cacheMessage, setCacheMessage] = useState<string | null>(null);
  const [launcherUpdate, setLauncherUpdate] = useState<LauncherUpdateStatus | null>(null);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [updateProgress, setUpdateProgress] = useState<number | null>(null);
  // True when the download was refused because Redline came from a package manager or Flatpak.
  const [updateByHand, setUpdateByHand] = useState(false);
  const [dismissedUpdatePromptVersion, setDismissedUpdatePromptVersion] = useState<string | null>(
    null,
  );
  const [installingUpdate, setInstallingUpdate] = useState<{
    version: string;
    error: string | null;
  } | null>(null);
  const [expandedReportStacks, setExpandedReportStacks] = useState<ReadonlySet<string>>(() =>
    readPersistedExpandedStacks(),
  );
  const [dismissedNoticeIds, setDismissedNoticeIds] = useState<ReadonlySet<string>>(
    () => new Set<string>(),
  );
  const [listPrompt, setListPrompt] = useState<ListPromptState | null>(null);
  const [askedExtras, setAskedExtras] = useState(loadExtrasAsked);
  const [extrasPrompt, setExtrasPrompt] = useState<ExtrasPromptState | null>(null);
  const [extrasExceptionFolders, setExtrasExceptionFolders] = useState<string[]>([]);
  const [lowSpacePrompt, setLowSpacePrompt] = useState<LowSpacePromptState | null>(null);
  const [scanFailedPrompt, setScanFailedPrompt] = useState<ScanFailedPromptState | null>(null);
  // The last switch that did not go through, shown on every page: a tile has no room for a reason.
  const [switchNotice, setSwitchNotice] = useState<{
    id: string;
    listingId: string;
    message: string;
  } | null>(null);
  const switchNoticeSeqRef = useRef(0);
  const [blockedFolders, setBlockedFolders] = useState<string[]>([]);

  const [installingMap, setInstallingMap] = useState<Record<string, InstallProgressEvent>>({});
  const [pausedDownloads, setPausedDownloads] = useState<Record<string, PausedDownloadInfo>>({});
  const [installErrors, setInstallErrors] = useState<Record<string, string>>({});
  // Why a switch on or off was refused (the game's profile could not be changed), by listing id.
  // Kept apart from installErrors because Retry there means "install again".
  const [switchErrors, setSwitchErrors] = useState<Record<string, string>>({});
  const [defenderNotices, setDefenderNotices] = useState<Record<string, string>>({});
  const [lastInstallAttempt, setLastInstallAttempt] = useState<
    Record<string, { target: PendingInstallTarget }>
  >({});

  const [defenderPrompt, setDefenderPrompt] = useState<PendingInstallTarget | null>(null);
  const [defenderTick, setDefenderTick] = useState(true);
  const [saveWarningPrompt, setSaveWarningPrompt] = useState<PendingInstallTarget | null>(null);
  const [sharedPartPrompt, setSharedPartPrompt] = useState<SharedPartConfirmState | null>(null);

  const [gameOpenPrompt, setGameOpenPrompt] = useState<QueuedModAction | null>(null);
  const [closingGame, setClosingGame] = useState(false);
  const [closeGameError, setCloseGameError] = useState<string | null>(null);
  const [waitingForClose, setWaitingForClose] = useState<QueuedModAction | null>(null);

  const [stoppingGame, setStoppingGame] = useState(false);
  const [stopGameFailed, setStopGameFailed] = useState(false);
  const [launchPolling, setLaunchPolling] = useState(false);

  const [networkOffline, setNetworkOffline] = useState<boolean>(() =>
    typeof navigator !== "undefined" ? !navigator.onLine : false,
  );
  const [queuedDownloads, setQueuedDownloads] = useState<Record<string, QueuedOfflineDownload>>({});

  const openListingIdRef = useRef<string | null>(openListingId);
  openListingIdRef.current = openListingId;
  const launcherOpenPingedRef = useRef(false);
  const lastPingedModIdRef = useRef<string | null>(null);
  const autoUpdatedAttemptedRef = useRef<Set<string>>(new Set());
  const outboxFlushInFlightRef = useRef(false);
  const startupOutboxFlushedRef = useRef(false);
  const prevNetworkOfflineRef = useRef(networkOffline);
  // Which installed ids are tools or overlays; they live outside the mods list (see mergeInstalledItems).
  const extraKindsRef = useRef<Map<string, "tool" | "overlay">>(new Map());
  // What is installed and listed right now, for the switch handlers (see switchOffDisplacedParts).
  const displacementRef = useRef<{
    items: InstalledItem[];
    listings: CatalogueListing[];
    catalogueLoading: boolean;
  }>({ items: [], listings: [], catalogueLoading: true });

  // Asks to switch off the overlay that is in the way (see `offerClash`, further down).
  const offerClashRef = useRef<(id: string, otherId: string, retry: () => void) => void>(() => {});
  // What tools and overlays were called while they were listed: one that leaves the list keeps it.
  const [extraNames, setExtraNames] = useState(loadRememberedNames);

  const snapshotRef = useRef<SetupSnapshot | null>(snapshot);
  snapshotRef.current = snapshot;
  const steamBuildCheckInFlightRef = useRef(false);

  const refreshSteamGameBuild = useCallback(async () => {
    const current = snapshotRef.current;
    if (current?.game.status !== "ready" || current.game.source !== "steam") return;
    if (steamBuildCheckInFlightRef.current) return;
    steamBuildCheckInFlightRef.current = true;
    try {
      const fresh = await bridge.setup.state();
      setSnapshot((prev) => {
        if (prev?.game.status !== "ready" || prev.game.source !== "steam") return prev;
        if (
          fresh.game.status !== "ready" ||
          fresh.game.build !== prev.game.build ||
          fresh.game.updateWaiting !== prev.game.updateWaiting
        ) {
          return fresh;
        }
        return prev;
      });
    } catch {
      // Keep the last known setup snapshot.
    } finally {
      steamBuildCheckInFlightRef.current = false;
    }
  }, []);

  const refreshMods = useCallback(async () => {
    try {
      const next = await bridge.mods.list();
      setModsSnapshot(next);
      if (!next.gameRunning) {
        setStopGameFailed(false);
      }
      return next;
    } catch {
      return null;
    }
  }, []);

  const refreshPausedDownloads = useCallback(async () => {
    try {
      const list = await bridge.mods.listPausedDownloads();
      const map: Record<string, PausedDownloadInfo> = {};
      for (const item of list) {
        map[item.listingId] = item;
      }
      setPausedDownloads(map);
    } catch {
      // Keep the last known paused downloads map.
    }
  }, []);

  const refreshCache = useCallback(async () => {
    try {
      setCacheStatus(await bridge.cache.status());
    } catch {
      // Keep the last reading; the gauge is only a hint.
    }
  }, []);

  const handleCleanCache = useCallback(async () => {
    setCleaningCache(true);
    setCacheMessage(null);
    try {
      const result = await bridge.cache.clean();
      switch (result.outcome) {
        case "cleaned":
          setCacheStatus(result.status);
          setCacheMessage(
            `Freed ${formatBytes(result.freedBytes)} (${result.removedCount} ${result.removedCount === 1 ? "folder" : "folders"}).`,
          );
          break;
        case "nothingToClean":
          setCacheMessage("Nothing to clean: every download belongs to an installed mod.");
          void refreshCache();
          break;
        case "gameRunning":
          setCacheMessage("Close the game first, then clean the cache.");
          break;
        case "error":
          setCacheMessage(result.reason);
          void refreshCache();
          break;
      }
    } catch (error) {
      setCacheMessage(typeof error === "string" ? error : "The cache could not be cleaned.");
    } finally {
      setCleaningCache(false);
    }
  }, [refreshCache]);

  const downloadLauncherUpdate = useCallback(async (status: LauncherUpdateStatus) => {
    if (status.state !== "available") return;
    setUpdateProgress(0);
    try {
      const result = await bridge.updater.download();
      if (result.outcome === "ready") {
        setLauncherUpdate({ ...status, downloaded: true });
      } else if (result.outcome === "failed" && isPackagedUpdateReason(result.reason)) {
        setUpdateByHand(true);
      }
    } finally {
      setUpdateProgress(null);
    }
  }, []);

  // Checks quietly and, when something is waiting and background download is enabled, downloads it (F11).
  const checkLauncherUpdate = useCallback(async () => {
    setCheckingUpdate(true);
    try {
      const status = await bridge.updater.check();
      setLauncherUpdate(status);
      const currentSettings = settingsRef.current;
      const autoDownload = currentSettings.autoDownloadLauncherUpdates ?? true;
      const isSkipped =
        status.state === "available" &&
        (currentSettings.skippedUpdateVersion ?? null) === status.version;
      if (
        status.state === "available" &&
        !status.downloaded &&
        (status.required || (autoDownload && !isSkipped))
      ) {
        await downloadLauncherUpdate(status);
      }
    } finally {
      setCheckingUpdate(false);
    }
  }, [downloadLauncherUpdate]);

  useEffect(() => {
    if (!settingsLoaded) return;
    void checkLauncherUpdate();
  }, [settingsLoaded, checkLauncherUpdate]);

  const updatePollStateRef = useRef({
    checkingUpdate,
    updateProgress,
    launcherUpdate,
  });
  updatePollStateRef.current = {
    checkingUpdate,
    updateProgress,
    launcherUpdate,
  };

  useEffect(() => {
    if (!settingsLoaded) return;
    const intervalId = window.setInterval(() => {
      const current = updatePollStateRef.current;
      if (
        current.checkingUpdate ||
        current.updateProgress !== null ||
        (current.launcherUpdate?.state === "available" && current.launcherUpdate.downloaded)
      ) {
        return;
      }
      void checkLauncherUpdate();
    }, LAUNCHER_UPDATE_POLL_MS);
    return () => window.clearInterval(intervalId);
  }, [settingsLoaded, checkLauncherUpdate]);

  useEffect(() => bridge.updater.onProgress((percent) => setUpdateProgress(percent)), []);
  useEffect(() => bridge.updater.onReady((status) => setLauncherUpdate(status)), []);

  // A `wotwmods://mod/<id>` link only asks for one mod's page. Only the id arrives here, already
  // shaped like a catalogue id; the effect further down decides what it may do.
  useEffect(
    () =>
      bridge.deepLink.onOpenMod((modId) => {
        linkSeqRef.current += 1;
        setLinkRequest({ modId, seq: linkSeqRef.current });
      }),
    [],
  );

  // A notice left by a link fades after a while; a newer one replaces it.
  useEffect(() => {
    if (!linkNotice) return;
    const timer = window.setTimeout(() => setLinkNotice(null), 10_000);
    return () => window.clearTimeout(timer);
  }, [linkNotice]);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      bridge.setup.state(),
      bridge.catalogue(),
      bridge.downloadCounts().catch(() => ({}) as DownloadCountsRecord),
      bridge.reports.counts().catch(() => ({}) as ReportCountsRecord),
      bridge.reports.myReports().catch(() => EMPTY_MY_REPORTS),
      bridge.support.listQueued().catch(() => [] as QueuedSupportRequest[]),
      bridge.favourites.list().catch(() => [] as string[]),
      bridge.mods.list().catch(() => null),
      bridge.mods.defenderPreference().catch(() => ({ prompted: false, enabled: true })),
      bridge.mods.updatePreferences().catch(() => DEFAULT_UPDATE_PREFS),
      bridge.reports.launcherVersion().catch(() => "0.1.0"),
      bridge.settings.get().catch(() => DEFAULT_SETTINGS),
    ]).then(
      ([
        nextSetup,
        nextCatalogue,
        nextCounts,
        nextReportCounts,
        nextMyReports,
        nextQueuedSupport,
        nextFavourites,
        nextMods,
        nextDefender,
        nextUpdatePrefs,
        nextLauncherVersion,
        nextSettings,
      ]) => {
        if (cancelled) return;
        setSnapshot(nextSetup);
        setCatalogueStatus(nextCatalogue);
        setDownloadCounts(nextCounts);
        setReportCounts(nextReportCounts);
        setMyReportsSnapshot(nextMyReports);
        setQueuedSupport(nextQueuedSupport);
        setFavouritesList(nextFavourites);
        if (nextMods) setModsSnapshot(nextMods);
        setDefenderPref(nextDefender);
        setDefenderTick(nextDefender.enabled);
        setUpdatePrefs(nextUpdatePrefs);
        setLauncherVersion(nextLauncherVersion);
        setSettings(nextSettings);
        setUiScaleSetting(nextSettings.uiScale);
        setActivePage(nextSettings.startPage);
        void refreshPausedDownloads();

        // Measured on its own: on a first start it reads every mod file not yet hashed, which
        // takes minutes for a few GB, and the window must not wait for it.
        void bridge.cache
          .status()
          .catch(() => null)
          .then((nextCache) => {
            if (!cancelled) setCacheStatus(nextCache);
          });

        // Background live refresh on startup: updates to the latest verified signed
        // catalogue, download counts, and open report counts without blocking initial render.
        void Promise.all([
          bridge.refreshCatalogue(),
          bridge.downloadCounts().catch(() => null),
          bridge.reports.counts().catch(() => null),
        ]).then(([refreshedCatalogue, refreshedCounts, refreshedReportCounts]) => {
          if (cancelled) return;
          void refreshSteamGameBuild();
          if (refreshedCatalogue.state === "verified" || nextCatalogue.state === "failed") {
            setCatalogueStatus(refreshedCatalogue);
          }
          if (refreshedCounts) {
            setDownloadCounts(refreshedCounts);
          }
          if (refreshedReportCounts) {
            setReportCounts(refreshedReportCounts);
          }
        });
      },
    );
    return () => {
      cancelled = true;
    };
  }, []);

  // Periodically refresh the signed catalogue in the background (~1 minute) and when the
  // window regains focus so new notices, news posts, and listing updates show up live.
  useEffect(() => {
    let cancelled = false;
    let lastCheckedAt = Date.now();

    const silentRefresh = () => {
      if (cancelled || document.hidden) return;
      lastCheckedAt = Date.now();
      void refreshSteamGameBuild();
      void Promise.all([
        bridge.refreshCatalogue(),
        bridge.downloadCounts().catch(() => null),
        bridge.reports.counts().catch(() => null),
      ]).then(([refreshedCatalogue, refreshedCounts, refreshedReportCounts]) => {
        if (cancelled) return;
        if (refreshedCatalogue.state === "verified") {
          setCatalogueStatus(refreshedCatalogue);
        }
        if (refreshedCounts) {
          setDownloadCounts(refreshedCounts);
        }
        if (refreshedReportCounts) {
          setReportCounts(refreshedReportCounts);
        }
      });
    };

    const intervalId = window.setInterval(silentRefresh, 60_000);
    const handleFocus = () => {
      if (Date.now() - lastCheckedAt >= 15_000) {
        silentRefresh();
      }
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      cancelled = true;
      window.clearInterval(intervalId);
      window.removeEventListener("focus", handleFocus);
    };
  }, [activePage, refreshSteamGameBuild]);

  // The server could not be reached: after the PC wakes up that is often only the network coming
  // back. Look again soon, twice, before the minute's own refresh, and as soon as it is back.
  const serverUnreachable =
    catalogueStatus?.state === "verified" && Boolean(catalogueStatus.offline);
  const quickTriesRef = useRef(0);
  useEffect(() => {
    if (!serverUnreachable) {
      quickTriesRef.current = 0;
      return;
    }
    const lookAgain = () => {
      void refreshSteamGameBuild();
      void bridge.refreshCatalogue().then((next) => {
        if (next.state === "verified") setCatalogueStatus(next);
      });
    };
    window.addEventListener("online", lookAgain);
    const delay: number | undefined = [5_000, 15_000][quickTriesRef.current];
    const timer =
      delay === undefined
        ? undefined
        : window.setTimeout(() => {
            quickTriesRef.current += 1;
            lookAgain();
          }, delay);
    return () => {
      window.removeEventListener("online", lookAgain);
      window.clearTimeout(timer);
    };
  }, [serverUnreachable, catalogueStatus, refreshSteamGameBuild]);

  // Track browser/OS online status for offline notices and queued downloads (F8).
  useEffect(() => {
    function handleOnline() {
      setNetworkOffline(false);
    }
    function handleOffline() {
      setNetworkOffline(true);
    }
    window.addEventListener("online", handleOnline);
    window.addEventListener("offline", handleOffline);
    return () => {
      window.removeEventListener("online", handleOnline);
      window.removeEventListener("offline", handleOffline);
    };
  }, []);

  // Re-read Mods\, profile.json, and Steam's build manifest whenever the window returns to the front (F4, §3.2).
  useEffect(() => {
    function handleWindowFocus() {
      void refreshMods();
      void refreshSteamGameBuild();
    }
    window.addEventListener("focus", handleWindowFocus);
    return () => window.removeEventListener("focus", handleWindowFocus);
  }, [refreshMods, refreshSteamGameBuild]);

  // Rust works out the hash of files it has not seen yet in the background; it says so after
  // each one, and the list is read again so the mod is recognised.
  useEffect(() => bridge.mods.onModsHashed(() => void refreshMods()), [refreshMods]);

  // Privacy-friendly launcher open ping: fires once per startup when online,
  // and only after the current terms have been accepted.
  const termsAccepted =
    snapshot !== null && snapshot.termsAcceptedVersion >= snapshot.termsVersion;
  useEffect(() => {
    if (launcherOpenPingedRef.current || networkOffline || !termsAccepted) return;
    launcherOpenPingedRef.current = true;
    void bridge.metrics.pingLauncherOpen().catch(() => {});
  }, [networkOffline, termsAccepted]);

  // Subscribe to Rust install progress events.
  useEffect(() => {
    return bridge.mods.onInstallProgress((event) => {
      if (event.stage === "paused") {
        setInstallingMap((prev) => withoutKey(prev, event.modId));
        void refreshPausedDownloads();
        return;
      }
      setPausedDownloads((prev) => withoutKey(prev, event.modId));
      setInstallingMap((prev) => ({ ...prev, [event.modId]: event }));
    });
  }, [refreshPausedDownloads]);

  const executeInstall = useCallback(
    async (
      modId: string,
      version: string | null,
      scanWithDefender: boolean,
      ignoreLowSpace = false,
    ): Promise<void> => {
      setLastInstallAttempt((prev) => ({
        ...prev,
        [modId]: { target: { kind: "mod", modId, version } },
      }));
      setPausedDownloads((prev) => withoutKey(prev, modId));
      setInstallErrors((prev) => {
        if (!(modId in prev)) return prev;
        const next = { ...prev };
        delete next[modId];
        return next;
      });
      setDefenderNotices((prev) => {
        if (!(modId in prev)) return prev;
        const next = { ...prev };
        delete next[modId];
        return next;
      });
      setInstallingMap((prev) => ({
        ...prev,
        [modId]: { modId, stage: "downloading", percent: 0 },
      }));

      try {
        const result = await bridge.mods.install(
          modId,
          version,
          scanWithDefender,
          ignoreLowSpace,
        );
        setModsSnapshot(result.snapshot);
        if (result.outcome === "gameRunning") {
          setCloseGameError(null);
          setGameOpenPrompt({ type: "install", modId, version, scanWithDefender });
        } else if (result.outcome === "paused") {
          void refreshPausedDownloads();
        } else if (result.outcome === "cancelled") {
          // Player stopped the download; leave the page clean without an error banner.
          void refreshPausedDownloads();
        } else if (
          result.outcome === "failed" ||
          result.outcome === "conflict" ||
          result.outcome === "waitingForPlayer"
        ) {
          setInstallErrors((prev) => ({ ...prev, [modId]: result.reason }));
          void refreshPausedDownloads();
        } else if (result.outcome === "scanFailed") {
          const reason = result.reason;
          setInstallErrors((prev) => ({ ...prev, [modId]: reason }));
          setScanFailedPrompt({
            listingId: modId,
            downloadIds: [modId],
            retry: () => void executeInstall(modId, version, false, ignoreLowSpace),
          });
        } else if (result.outcome === "lowDiskSpace") {
          setLowSpacePrompt({
            listingId: modId,
            freeBytes: result.freeBytes,
            requiredBytes: result.requiredBytes,
            retry: () => void executeInstall(modId, version, scanWithDefender, true),
          });
        } else {
          if (result.defenderNotice) {
            const notice = result.defenderNotice;
            setDefenderNotices((prev) => ({ ...prev, [modId]: notice }));
          }
          void refreshPausedDownloads();
          void refreshCache();
          window.setTimeout(() => {
            void bridge
              .downloadCounts()
              .then((counts) => setDownloadCounts(counts))
              .catch(() => {});
          }, 800);
        }
      } catch (error) {
        setInstallErrors((prev) => ({
          ...prev,
          [modId]:
            typeof error === "string"
              ? error
              : "The download failed. Nothing was installed.",
        }));
      } finally {
        setInstallingMap((prev) => {
          if (!(modId in prev)) return prev;
          const next = { ...prev };
          delete next[modId];
          return next;
        });
      }
    },
    [refreshCache, refreshPausedDownloads],
  );

  const executeInstallPack = useCallback(
    async (
      packId: string,
      partIds: string[],
      scanWithDefender: boolean,
      ignoreLowSpace = false,
    ): Promise<void> => {
      setLastInstallAttempt((prev) => ({
        ...prev,
        [packId]: { target: { kind: "pack", packId, partIds } },
      }));
      setInstallErrors((prev) => {
        if (!(packId in prev)) return prev;
        const next = { ...prev };
        delete next[packId];
        return next;
      });
      setDefenderNotices((prev) => {
        if (!(packId in prev)) return prev;
        const next = { ...prev };
        delete next[packId];
        return next;
      });
      setInstallingMap((prev) => ({
        ...prev,
        [packId]: { modId: packId, stage: "downloading", percent: 0 },
      }));

      try {
        const result = await bridge.mods.installPack(
          packId,
          partIds,
          scanWithDefender,
          ignoreLowSpace,
        );
        setModsSnapshot(result.snapshot);
        if (result.outcome === "gameRunning") {
          setCloseGameError(null);
          setGameOpenPrompt({ type: "installPack", packId, partIds, scanWithDefender });
        } else if (result.outcome === "paused") {
          void refreshPausedDownloads();
        } else if (result.outcome === "cancelled") {
          // Player cancelled pack installation.
          void refreshPausedDownloads();
        } else if (
          result.outcome === "failed" ||
          result.outcome === "conflict" ||
          result.outcome === "waitingForPlayer"
        ) {
          setInstallErrors((prev) => ({ ...prev, [packId]: result.reason }));
          void refreshPausedDownloads();
        } else if (result.outcome === "scanFailed") {
          const reason = result.reason;
          setInstallErrors((prev) => ({ ...prev, [packId]: reason }));
          setScanFailedPrompt({
            listingId: packId,
            downloadIds: [packId, ...partIds],
            retry: () => void executeInstallPack(packId, partIds, false, ignoreLowSpace),
          });
        } else if (result.outcome === "lowDiskSpace") {
          setLowSpacePrompt({
            listingId: packId,
            freeBytes: result.freeBytes,
            requiredBytes: result.requiredBytes,
            retry: () => void executeInstallPack(packId, partIds, scanWithDefender, true),
          });
        } else {
          if (result.defenderNotice) {
            const notice = result.defenderNotice;
            setDefenderNotices((prev) => ({ ...prev, [packId]: notice }));
          }
          void refreshPausedDownloads();
          void refreshCache();
          window.setTimeout(() => {
            void bridge
              .downloadCounts()
              .then((counts) => setDownloadCounts(counts))
              .catch(() => {});
          }, 800);
        }
      } catch (error) {
        setInstallErrors((prev) => ({
          ...prev,
          [packId]:
            typeof error === "string"
              ? error
              : "The pack download failed. Some parts may not have been installed.",
        }));
      } finally {
        setInstallingMap((prev) => {
          const next = { ...prev };
          delete next[packId];
          for (const partId of partIds) {
            delete next[partId];
          }
          return next;
        });
      }
    },
    [refreshCache, refreshPausedDownloads],
  );

  /** The name of a mod or add-on for the player, never the bare id when there is a name. */
  const titleOf = useCallback((id: string): string => {
    const { items, listings } = displacementRef.current;
    return (
      listings.find((entry) => entry.id === id)?.title ??
      (items.find((entry) => entry.id === id)?.displayName.trim() || id)
    );
  }, []);

  // The background update of an overlay: the same install as the Update button, but it never asks
  // (Rust scans, or trusts the exception the overlay was installed with) and it gives way to a file
  // the player changed: the answer is `waitingForPlayer` and the page keeps its Update button.
  const executeAutoOverlayUpdate = useCallback(
    async (overlayId: string, version: string): Promise<void> => {
      setInstallErrors((prev) => withoutKey(prev, overlayId));
      setInstallingMap((prev) => ({
        ...prev,
        [overlayId]: { modId: overlayId, stage: "downloading", percent: 0 },
      }));
      try {
        const result = await bridge.mods.installOverlay(
          overlayId,
          version,
          "scan",
          false,
          false,
          true,
        );
        setModsSnapshot(result.snapshot);
        if (result.outcome === "installed") {
          setDefenderNotices((prev) =>
            withNotice(prev, overlayId, describeKeptFiles(keptFilesOf(result))),
          );
          void refreshCache();
        } else if (
          result.outcome === "failed" ||
          result.outcome === "scanFailed" ||
          result.outcome === "conflict"
        ) {
          const reason =
            result.outcome === "conflict" && result.conflictWith
              ? `Not updated. ${describeClash(titleOf(overlayId), titleOf(result.conflictWith))}`
              : result.reason;
          setInstallErrors((prev) => ({ ...prev, [overlayId]: reason }));
          void refreshPausedDownloads();
        }
        // Waiting for the player, the game running, a stopped download or low disk space: nothing
        // is shown and nothing is asked. The update stays on offer.
      } catch {
        // Same: the Update button is still there.
      } finally {
        setInstallingMap((prev) => withoutKey(prev, overlayId));
      }
    },
    [refreshCache, refreshPausedDownloads, titleOf],
  );

  // Installs a chain in order: required dependencies, then the listing, then whatever must be
  // switched on with it. Stops at the first problem and reports it on the listing's own page.
  const runChain = useCallback(
    async (
      chain: InstallChain,
      choice: DefenderChoice,
      modScan: boolean,
      ignoreLowSpace = false,
    ): Promise<void> => {
      const { mainId } = chain;
      const stepIds = chain.steps.flatMap((step) =>
        step.partIds ? [step.listingId, ...step.partIds] : [step.listingId],
      );
      setLastInstallAttempt((prev) => ({
        ...prev,
        [mainId]: { target: { kind: "chain", chain } },
      }));
      setInstallErrors((prev) => withoutKey(prev, mainId));
      setDefenderNotices((prev) => withoutKey(prev, mainId));
      if (chain.steps.length > 0) {
        setInstallingMap((prev) => ({
          ...prev,
          [mainId]: prev[mainId] ?? { modId: mainId, stage: "downloading", percent: 0 },
        }));
      }

      const remaining = [...chain.steps];
      try {
        while (remaining.length > 0) {
          const step = remaining[0];
          const result =
            step.kind === "tool"
              ? await bridge.mods.installTool(
                  step.listingId,
                  step.version,
                  choice,
                  ignoreLowSpace,
                )
              : step.kind === "overlay"
                ? await bridge.mods.installOverlay(
                    step.listingId,
                    step.version,
                    choice,
                    step.enable,
                    ignoreLowSpace,
                  )
                : step.kind === "pack"
                  ? await bridge.mods.installPack(
                      step.listingId,
                      step.partIds ?? [],
                      modScan,
                      ignoreLowSpace,
                    )
                  : await bridge.mods.install(step.listingId, step.version, modScan, ignoreLowSpace);
          setModsSnapshot(result.snapshot);
          if (result.outcome === "gameRunning") {
            setCloseGameError(null);
            setGameOpenPrompt({
              type: "chain",
              chain: { ...chain, steps: [...remaining] },
              choice,
              modScan,
            });
            return;
          }
          if (result.outcome === "paused") {
            void refreshPausedDownloads();
            return;
          }
          if (result.outcome === "cancelled") {
            void refreshPausedDownloads();
            return;
          }
          if (result.outcome === "lowDiskSpace") {
            setLowSpacePrompt({
              listingId: step.listingId,
              freeBytes: result.freeBytes,
              requiredBytes: result.requiredBytes,
              retry: () =>
                void runChain({ ...chain, steps: [...remaining] }, choice, modScan, true),
            });
            return;
          }
          if (result.outcome === "conflict" && result.conflictWith) {
            // A fresh install is on this PC by now, only off; an update changed nothing yet.
            const isHereButOff = result.snapshot.overlays?.some(
              (overlay) => overlay.id === step.listingId && !overlay.enabled,
            );
            const rest: InstallChain = isHereButOff
              ? {
                  ...chain,
                  steps: remaining.slice(1),
                  enableIds: [{ id: step.listingId, kind: "overlay" }, ...chain.enableIds],
                }
              : { ...chain, steps: [...remaining] };
            offerClashRef.current(step.listingId, result.conflictWith, () =>
              void runChain(rest, choice, modScan, ignoreLowSpace),
            );
            return;
          }
          if (result.outcome === "scanFailed") {
            setScanFailedPrompt({
              listingId: step.listingId,
              downloadIds: [step.listingId, ...(step.partIds ?? [])],
              retry: () =>
                void runChain(
                  { ...chain, steps: [...remaining] },
                  "withoutScan",
                  false,
                  ignoreLowSpace,
                ),
            });
          }
          if (result.outcome !== "installed") {
            const reason = result.reason;
            setInstallErrors((prev) => ({
              ...prev,
              [mainId]: step.listingId === mainId ? reason : `${titleOf(step.listingId)}: ${reason}`,
            }));
            // A dropped connection keeps what arrived, and it shows as a paused download.
            void refreshPausedDownloads();
            return;
          }
          if (step.kind === "mod" && step.enable) {
            const enabled = await bridge.mods.setEnabled(step.listingId, true);
            setModsSnapshot(enabled.snapshot);
          }
          if (step.listingId === mainId) {
            const keptNotice = describeKeptFiles(keptFilesOf(result));
            setDefenderNotices((prev) => withNotice(prev, mainId, keptNotice));
          }
          if (result.defenderNotice && step.listingId === mainId) {
            const notice = result.defenderNotice;
            setDefenderNotices((prev) => withNotice(prev, mainId, notice));
          }
          remaining.shift();
        }

        const pending = [...chain.enableIds];
        while (pending.length > 0) {
          const target = pending[0];
          const enabled =
            target.kind === "overlay"
              ? await bridge.mods.setOverlayEnabled(target.id, true)
              : await bridge.mods.setEnabled(target.id, true);
          setModsSnapshot(enabled.snapshot);
          if (enabled.outcome === "gameRunning") {
            setCloseGameError(null);
            setGameOpenPrompt({
              type: "chain",
              chain: { ...chain, steps: [], enableIds: [...pending] },
              choice,
              modScan,
            });
            return;
          }
          if (enabled.outcome === "conflict" && enabled.conflictWith) {
            const rest = { ...chain, steps: [], enableIds: [...pending] };
            offerClashRef.current(target.id, enabled.conflictWith, () =>
              void runChain(rest, choice, modScan, ignoreLowSpace),
            );
            return;
          }
          if (
            enabled.outcome === "conflict" ||
            enabled.outcome === "error" ||
            enabled.outcome === "copyMissing"
          ) {
            const reason = enabled.reason;
            setInstallErrors((prev) => ({ ...prev, [mainId]: reason }));
            return;
          }
          pending.shift();
        }

        window.setTimeout(() => {
          void bridge
            .downloadCounts()
            .then((counts) => setDownloadCounts(counts))
            .catch(() => {});
        }, 800);
        void refreshCache();
      } catch (error) {
        setInstallErrors((prev) => ({
          ...prev,
          [mainId]:
            typeof error === "string"
              ? error
              : "The download failed. Nothing more was installed.",
        }));
      } finally {
        setInstallingMap((prev) => {
          const next = { ...prev };
          delete next[mainId];
          for (const id of stepIds) delete next[id];
          return next;
        });
      }
    },
    [refreshCache, refreshPausedDownloads, titleOf],
  );

  const executeRemove = useCallback(async (modId: string, isLocalOnly: boolean) => {
    countUse("remove");
    try {
      const extraKind = extraKindsRef.current.get(modId);
      const result =
        extraKind === "overlay"
          ? await bridge.mods.removeOverlay(modId)
          : extraKind === "tool"
            ? await bridge.mods.removeTool(modId)
            : await bridge.mods.remove(modId);
      setModsSnapshot(result.snapshot);
      if (result.outcome === "gameRunning") {
        setCloseGameError(null);
        setGameOpenPrompt({ type: "remove", modId });
        return;
      }
      if (result.outcome === "error") {
        setInstallErrors((prev) => ({ ...prev, [modId]: result.reason }));
        return;
      }
      // Its hidden parts go with it.
      const { listings, items } = displacementRef.current;
      const here = new Set(items.map((item) => item.listingId));
      for (const partId of hiddenPartsLeftBehind(modId, listings, (id) => here.has(id))) {
        const part = await bridge.mods.removeOverlay(partId);
        setModsSnapshot(part.snapshot);
      }
      setInstallErrors((prev) => {
        if (!(modId in prev)) return prev;
        const next = { ...prev };
        delete next[modId];
        return next;
      });
      setDefenderNotices((prev) => {
        const cleared = withoutKey(prev, modId);
        return extraKind === "overlay"
          ? withNotice(cleared, modId, describeKeptFiles(keptFilesOf(result)))
          : cleared;
      });
      if (
        isLocalOnly &&
        (openListingIdRef.current === modId || openListingIdRef.current === localOpenId(modId))
      ) {
        setOpenListingId(null);
      }
    } catch (error) {
      setInstallErrors((prev) => ({
        ...prev,
        [modId]: typeof error === "string" ? error : "Could not remove that mod.",
      }));
    }
  }, []);

  const executeRemoveMany = useCallback(async (modIds: string[], listingId?: string) => {
    try {
      const result = await bridge.mods.removeMany(modIds);
      setModsSnapshot(result.snapshot);
      if (result.outcome === "gameRunning") {
        setCloseGameError(null);
        setGameOpenPrompt({ type: "removeMany", modIds });
        return;
      }
      if (result.outcome === "error" && listingId) {
        setInstallErrors((prev) => ({ ...prev, [listingId]: result.reason }));
      }
    } catch (error) {
      if (listingId) {
        setInstallErrors((prev) => ({
          ...prev,
          [listingId]: typeof error === "string" ? error : "Could not remove those mods.",
        }));
      }
    }
  }, []);

  // The game lets only one mod hold some slots (the tripod skin), so switching a mod on can switch
  // another off. When that one is a part of a pack, the pack's other parts go off in the same move
  // so a pack is never left half on, and a dismissible notice explains why the pack went off.
  // `before` is what was installed before the switch.
  const switchOffDisplacedParts = useCallback(
    async (
      before: InstalledItem[],
      result: ModActionResult,
      requestedIds: string[],
      activatingId?: string,
    ) => {
      if (result.outcome !== "ok") return;
      const { listings, catalogueLoading } = displacementRef.current;
      const after = mergeInstalledItems(result.snapshot, listings, { catalogueLoading });
      const displacedPacks = findDisplacedInstalledPacks({
        before,
        after,
        requestedIds,
        listings,
        installedPacks: result.snapshot.installedPacks,
        activatingId,
      });
      if (displacedPacks.length > 0) {
        const sourceId = activatingId ?? requestedIds[0];
        const newListing = sourceId ? listings.find((entry) => entry.id === sourceId) : undefined;
        const newItem = sourceId ? after.find((entry) => entry.id === sourceId) : undefined;
        const newTitle =
          newListing?.title ?? (newItem?.displayName.trim() || sourceId || "another mod");
        const message = formatDisplacedPacksNotice(displacedPacks, newTitle);
        if (message) {
          slotSwitchSeqRef.current += 1;
          setSlotSwitchNotice({ id: `slot-switch-${slotSwitchSeqRef.current}`, message });
        }
      }
      const rest = findPartsToSwitchOffWithDisplaced({
        before,
        after,
        requestedIds,
        listings,
        installedPacks: result.snapshot.installedPacks,
      });
      if (rest.length === 0) return;
      const followUp = await bridge.mods.setManyEnabled(rest, false);
      setModsSnapshot(followUp.snapshot);
    },
    [],
  );

  // `listingId` is the pack (or mod) the switch was asked on: a refusal is shown on its page and
  // tile as an error line instead of leaving the buttons looking dead.
  const executeSetManyEnabled = useCallback(
    async (modIds: string[], enabled: boolean, listingId?: string) => {
      const showError = (reason: string | null) => {
        if (!listingId) return;
        setSwitchErrors((prev) => {
          if (reason === null) {
            if (!(listingId in prev)) return prev;
            const next = { ...prev };
            delete next[listingId];
            return next;
          }
          return { ...prev, [listingId]: reason };
        });
      };
      try {
        const before = displacementRef.current.items;
        const result = await bridge.mods.setManyEnabled(modIds, enabled);
        setModsSnapshot(result.snapshot);
        if (result.outcome === "gameRunning") {
          setCloseGameError(null);
          setGameOpenPrompt({ type: "setManyEnabled", modIds, enabled, listingId });
        } else if (result.outcome === "error") {
          showError(result.reason);
        } else {
          showError(null);
          if (enabled) await switchOffDisplacedParts(before, result, modIds, listingId);
        }
      } catch (error) {
        showError(typeof error === "string" ? error : "Could not switch those mods.");
        void refreshMods();
      }
    },
    [refreshMods, switchOffDisplacedParts],
  );

  const loadedCatalogue =
    catalogueStatus && catalogueStatus.state !== "failed" ? catalogueStatus.catalogue : null;

  const allListings = useMemo(() => loadedCatalogue?.listings ?? [], [loadedCatalogue]);

  // What is on this PC, each `.wotwmod` recognised by the hash of its file against the catalogue
  // and by nothing else. While the first catalogue is still loading nothing is called unknown.
  const catalogueLoading = catalogueStatus === null;
  const installedItems = useMemo(
    () => mergeInstalledItems(modsSnapshot, allListings, { catalogueLoading, names: extraNames }),
    [modsSnapshot, allListings, catalogueLoading, extraNames],
  );

  useEffect(() => {
    if (!modsSnapshot || allListings.length === 0) return;
    const next = updateRememberedNames(extraNames, modsSnapshot, allListings);
    if (next === extraNames) return;
    setExtraNames(next);
    saveRememberedNames(next);
  }, [modsSnapshot, allListings, extraNames]);

  // Only items recognised as a listing, by that listing's id: an unknown mod is never in it,
  // even when its file wears a listing's id.
  const installedById = useMemo(() => linkedItemsById(installedItems), [installedItems]);

  const installedPacks = useMemo(() => modsSnapshot?.installedPacks ?? [], [modsSnapshot]);

  displacementRef.current = { items: installedItems, listings: allListings, catalogueLoading };

  // What a bug report may be about: a mod Redline knows, or a file with an id of its own. A file
  // of unknown origin that only wears a listing's id is left out, so a report cannot land on
  // that listing's creator.
  const reportableItems = useMemo(
    () =>
      installedItems.filter(
        (item) =>
          (item.listingId !== null || !allListings.some((listing) => listing.id === item.id)) &&
          !isCoveredHiddenPart(item.id, allListings, (id) =>
            installedItems.some((other) => other.listingId === id),
          ),
      ),
    [installedItems, allListings],
  );

  const runQueuedGameAction = useCallback(
    (action: QueuedModAction) => {
      switch (action.type) {
        case "install":
          void executeInstall(action.modId, action.version, action.scanWithDefender);
          break;
        case "installPack":
          void executeInstallPack(action.packId, action.partIds, action.scanWithDefender);
          break;
        case "remove": {
          const isLocal = installedItems.some(
            (item) => item.id === action.modId && item.listingId === null,
          );
          void executeRemove(action.modId, isLocal);
          break;
        }
        case "removeMany":
          void executeRemoveMany(action.modIds);
          break;
        case "setManyEnabled":
          void executeSetManyEnabled(action.modIds, action.enabled, action.listingId);
          break;
        case "chain":
          void runChain(action.chain, action.choice, action.modScan);
          break;
      }
    },
    [
      installedItems,
      executeInstall,
      executeInstallPack,
      runChain,
      executeRemove,
      executeRemoveMany,
      executeSetManyEnabled,
    ],
  );

  // Poll while the game runs, right after Play launch, or while an action waits for exit (§3.2, F4).
  const shouldPollGame =
    Boolean(modsSnapshot?.gameRunning) || waitingForClose !== null || launchPolling;
  useEffect(() => {
    if (!shouldPollGame) return;
    let active = true;
    const timer = window.setInterval(() => {
      void refreshMods().then((latest) => {
        if (!active || !latest) return;
        if (latest.gameRunning && launchPolling) {
          setLaunchPolling(false);
        }
        if (!latest.gameRunning && waitingForClose) {
          const action = waitingForClose;
          setWaitingForClose(null);
          runQueuedGameAction(action);
        }
      });
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [shouldPollGame, launchPolling, waitingForClose, refreshMods, runQueuedGameAction]);

  const favourites = useMemo(() => new Set(favouritesList), [favouritesList]);

  extraKindsRef.current = new Map<string, "tool" | "overlay">([
    ...(modsSnapshot?.tools ?? []).map((tool) => [tool.id, "tool"] as const),
    ...(modsSnapshot?.overlays ?? []).map((overlay) => [overlay.id, "overlay"] as const),
  ]);

  // Look in the game folder for overlays put there by hand when My Mods opens and after an
  // overlay is installed, linked or removed (the ids change); never on a timer.
  const overlayIdsKey = (modsSnapshot?.overlays ?? [])
    .map((overlay) => overlay.id)
    .sort()
    .join("|");
  const detectReady = Boolean(loadedCatalogue) && modsSnapshot !== null;
  const catalogueNumber = loadedCatalogue?.number ?? 0;

  const refreshGameFolderFindings = useCallback(async () => {
    try {
      setGameFolderFindings(await bridge.mods.detectGameFolderOverlays());
    } catch {
      // The section simply stays as it was.
    }
  }, []);

  useEffect(() => {
    if (activePage !== "my-mods" || !detectReady) return;
    void refreshGameFolderFindings();
  }, [activePage, detectReady, catalogueNumber, overlayIdsKey, refreshGameFolderFindings]);

  const handleLinkDetectedOverlay = useCallback(
    (listingId: string) => {
      setLinkMessage(null);
      setLinkingOverlayId(listingId);
      void bridge.mods
        .adoptDetectedOverlay(listingId)
        .then((result) => {
          setModsSnapshot(result.snapshot);
          // Fixed words only: the reason from Rust can name a file in the game folder.
          if (result.outcome === "gameRunning") {
            setLinkMessage("Close the game first.");
          } else if (result.outcome === "conflict") {
            setLinkMessage("Another overlay already uses some of these files. Turn it off first.");
          } else if (result.outcome === "error") {
            setLinkMessage("Couldn't link these files.");
          }
          void refreshGameFolderFindings();
        })
        .catch(() => setLinkMessage("Couldn't link these files."))
        .finally(() => setLinkingOverlayId(null));
    },
    [refreshGameFolderFindings],
  );

  const myModsSnapshot = useMemo(
    () => (modsSnapshot ? { ...modsSnapshot, mods: installedItems } : null),
    [modsSnapshot, installedItems],
  );

  // Whether a Steam update waits is read from disk; look again whenever the game was looked at.
  const { refresh: refreshVersions } = gameVersions;
  const readyFolder = snapshot?.game.status === "ready" ? snapshot.game.folderDisplay : null;
  const steamUpdateWaiting = snapshot?.game.status === "ready" && snapshot.game.updateWaiting;
  useEffect(() => {
    void refreshVersions();
  }, [refreshVersions, steamUpdateWaiting, readyFolder, modsSnapshot?.gameRunning]);

  const readyGameBuild =
    snapshot?.game.status === "ready"
      ? playedBuild(gameVersions.snapshot, snapshot.game.build)
      : null;

  const installedEntries = useMemo(() => {
    if (!modsSnapshot) return [];
    return buildInstalledModEntries({
      mods: installedItems,
      listings: allListings,
      gameBuild: readyGameBuild,
      favourites,
      installing: installingMap,
      duplicateIds: modsSnapshot.duplicateIds,
      installedPacks,
    });
  }, [
    modsSnapshot,
    installedItems,
    allListings,
    readyGameBuild,
    favourites,
    installingMap,
    installedPacks,
  ]);

  const waitingUpdateCount = useMemo(
    () => countWaitingUpdates(installedEntries),
    [installedEntries],
  );

  const playWarning = useMemo(
    () => hasEnabledMarkedMod(installedItems, allListings, readyGameBuild),
    [installedItems, allListings, readyGameBuild],
  );

  const catalogueStale =
    catalogueStatus?.state === "verified" &&
    catalogueStatus.source !== "dev" &&
    (Boolean(catalogueStatus.stale) || isCatalogueStale(catalogueStatus.catalogue.generatedAt));

  const catalogueExpired30d =
    catalogueStatus?.state === "verified" &&
    catalogueStatus.source !== "dev" &&
    (Boolean(catalogueStatus.expiredForDownloads) ||
      isCatalogueExpiredForDownloads(catalogueStatus.catalogue.generatedAt));

  const isServerUnreachable =
    catalogueStatus?.state === "verified" && Boolean(catalogueStatus.offline);

  const isOfflineIndicator =
    networkOffline ||
    isServerUnreachable ||
    catalogueStatus?.state === "failed" ||
    catalogueStale ||
    catalogueExpired30d;

  const offlineHoverText = useMemo(
    () =>
      formatOfflineHoverText({
        networkOffline: networkOffline || isServerUnreachable,
        generatedAt: loadedCatalogue?.generatedAt ?? null,
        expiredForDownloads: catalogueExpired30d,
      }),
    [networkOffline, isServerUnreachable, loadedCatalogue, catalogueExpired30d],
  );

  const offlineBannerText = useMemo(() => {
    if (!loadedCatalogue) return null;
    if (catalogueExpired30d) {
      return "Mods list is over 30 days old. Downloads wait until refreshed.";
    }
    if (networkOffline) {
      const age = formatCatalogueAge(loadedCatalogue.generatedAt);
      return `Offline. Showing cached mods list (${age}).`;
    }
    if (isServerUnreachable) {
      const age = formatCatalogueAge(loadedCatalogue.generatedAt);
      return `Can't reach the server. Showing cached mods list (${age}).`;
    }
    if (catalogueStale) {
      const age = formatCatalogueAge(loadedCatalogue.generatedAt);
      return `Showing cached mods list (${age}).`;
    }
    return null;
  }, [loadedCatalogue, catalogueExpired30d, networkOffline, isServerUnreachable, catalogueStale]);

  // Fresh tools and overlays ask about Defender; updates and covered packOnly parts skip the popup.
  const startChain = useCallback(
    (chain: InstallChain) => {
      if (chainNeedsDefenderHeadsUp(chain, { listings: allListings, snapshot: modsSnapshot })) {
        setExtrasPrompt({ chain });
        return;
      }
      // No scanner on Linux, so there is nothing to ask about.
      if (chain.steps.length > 0 && !defenderPref.prompted && !isLinux) {
        setDefenderTick(defenderPref.enabled);
        setDefenderPrompt({ kind: "chain", chain });
        return;
      }
      void runChain(chain, defenderPref.enabled ? "scan" : "withoutScan", defenderPref.enabled);
    },
    [allListings, modsSnapshot, defenderPref, isLinux, runChain],
  );

  const startTargetWithDefenderCheck = useCallback(
    (target: PendingInstallTarget) => {
      if (target.kind === "chain") {
        startChain(target.chain);
        return;
      }
      if (!defenderPref.prompted && !isLinux) {
        setDefenderTick(defenderPref.enabled);
        setDefenderPrompt(target);
        return;
      }
      if (target.kind === "mod") {
        void executeInstall(target.modId, target.version, defenderPref.enabled);
      } else {
        void executeInstallPack(target.packId, target.partIds, defenderPref.enabled);
      }
    },
    [defenderPref, isLinux, executeInstall, executeInstallPack, startChain],
  );

  const queueOrStartTarget = useCallback(
    (target: PendingInstallTarget, isUpdateOrRollback: boolean) => {
      const targetId =
        target.kind === "mod"
          ? target.modId
          : target.kind === "pack"
            ? target.packId
            : target.chain.mainId;
      if (networkOffline || catalogueExpired30d) {
        const reason: ModQueuedReason = catalogueExpired30d ? "staleCatalogue" : "offline";
        setQueuedDownloads((prev) => ({
          ...prev,
          [targetId]:
            target.kind === "mod"
              ? { kind: "mod", modId: target.modId, version: target.version, reason }
              : target.kind === "pack"
                ? { kind: "pack", packId: target.packId, partIds: target.partIds, reason }
                : { kind: "chain", chain: target.chain, reason },
        }));
        return;
      }

      if (isUpdateOrRollback && updatePrefs.saveVersionWarning) {
        setSaveWarningPrompt(target);
        return;
      }

      startTargetWithDefenderCheck(target);
    },
    [networkOffline, catalogueExpired30d, updatePrefs.saveVersionWarning, startTargetWithDefenderCheck],
  );

  // Drain offline-queued downloads cleanly once back online, catalogue is fresh, and game is closed (F8).
  useEffect(() => {
    if (networkOffline || catalogueExpired30d || modsSnapshot?.gameRunning) return;
    const entries = Object.values(queuedDownloads);
    if (entries.length === 0) return;

    setQueuedDownloads({});
    for (const item of entries) {
      if (item.kind === "mod") {
        startTargetWithDefenderCheck({ kind: "mod", modId: item.modId, version: item.version });
      } else if (item.kind === "pack") {
        startTargetWithDefenderCheck({
          kind: "pack",
          packId: item.packId,
          partIds: item.partIds,
        });
      } else {
        startTargetWithDefenderCheck({ kind: "chain", chain: item.chain });
      }
    }
  }, [
    networkOffline,
    catalogueExpired30d,
    modsSnapshot?.gameRunning,
    queuedDownloads,
    startTargetWithDefenderCheck,
  ]);

  // Periodic 3-hour catalogue check & background auto-update (F6).
  // Never auto-applies creator-marked updates (`resolveInstalledUpdate` skips `notWorkingOn`).
  // Only a mod recognised by its file hash is ever updated. Whether a part is updated follows
  // `resolveAutoUpdate`: its own page's choice, else its packs' choice, else the global one. A
  // pack-only part is updated through the pack that shows it, never on its own.
  useEffect(() => {
    if (
      !modsSnapshot ||
      modsSnapshot.gameRunning ||
      !loadedCatalogue ||
      readyGameBuild === null ||
      networkOffline ||
      catalogueExpired30d
    ) {
      return;
    }

    const listingById = new Map<string, CatalogueListing>();
    for (const listing of allListings) {
      listingById.set(listing.id, listing);
    }

    const shownPacks = resolveShownPacks(allListings, installedById, installedPacks);
    const shownPacksOf = (partId: string) =>
      allListings.filter(
        (pack) => shownPacks.has(pack.id) && pack.parts.some((part) => part.modId === partId),
      );
    const viaPack = new Map<string, string[]>();
    const waits = (listing: CatalogueListing) =>
      updateWaitsForPlayer(listing, allListings, presenceFrom(installedById), launcherVersion);

    for (const item of installedItems) {
      if (item.listingId === null || installingMap[item.id]) continue;
      const listing = listingById.get(item.listingId);
      if (!listing || listing.kind !== "mod") continue;
      const packs = shownPacksOf(item.listingId);
      if (
        !resolveAutoUpdate(
          updatePrefs,
          item.listingId,
          packs.map((pack) => pack.id),
        )
      ) {
        continue;
      }

      const updateStatus = resolveInstalledUpdate(
        item,
        listing,
        readyGameBuild,
        allListings,
      );
      if (!updateStatus.updateWaiting || !updateStatus.recommendedVersion) continue;

      const attemptKey = `${item.listingId}@${updateStatus.recommendedVersion}`;
      if (autoUpdatedAttemptedRef.current.has(attemptKey) || waits(listing)) continue;

      if (listing.packOnly) {
        // Through the pack that shows it. A pack with a required part missing is left for the
        // player: the installer would need that part downloaded too, and nothing is downloaded
        // unasked beyond the update itself.
        const owner = packs[0];
        if (!owner || installingMap[owner.id]) continue;
        if (
          resolvePackInstalledState(
            owner,
            allListings,
            installedById,
            readyGameBuild,
            undefined,
            installedPacks,
          ).missingRequiredPartIds.length > 0
        ) {
          continue;
        }
        autoUpdatedAttemptedRef.current.add(attemptKey);
        viaPack.set(owner.id, [...(viaPack.get(owner.id) ?? []), item.listingId]);
        continue;
      }
      autoUpdatedAttemptedRef.current.add(attemptKey);
      void executeInstall(item.listingId, updateStatus.recommendedVersion, defenderPref.enabled);
    }

    // Only the parts that are due go to the pack's installer: the rest of its parts keep
    // whatever version their own setting says.
    for (const [packId, partIds] of viaPack) {
      void executeInstallPack(packId, partIds, defenderPref.enabled);
    }

    // Overlays follow the same setting, with their own rules (see `pickOverlayAutoUpdates`): never
    // while the game runs or starts, never a tool, never one Redline only linked.
    for (const pick of pickOverlayAutoUpdates({
      items: installedItems,
      listings: allListings,
      prefs: updatePrefs,
      gameBuild: readyGameBuild,
      gameRunning: modsSnapshot.gameRunning,
      launching: launchPolling,
      installing: installingMap,
      attempted: autoUpdatedAttemptedRef.current,
      waits,
    })) {
      autoUpdatedAttemptedRef.current.add(pick.attemptKey);
      void executeAutoOverlayUpdate(pick.listingId, pick.version);
    }
  }, [
    modsSnapshot,
    installedItems,
    installedById,
    installedPacks,
    loadedCatalogue,
    allListings,
    readyGameBuild,
    networkOffline,
    catalogueExpired30d,
    updatePrefs,
    installingMap,
    defenderPref.enabled,
    launchPolling,
    launcherVersion,
    executeInstall,
    executeInstallPack,
    executeAutoOverlayUpdate,
  ]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      void refreshSteamGameBuild();
      void Promise.all([
        bridge.refreshCatalogue(),
        bridge.downloadCounts().catch(() => null),
      ]).then(([next, counts]) => {
        setCatalogueStatus(next);
        if (counts) setDownloadCounts(counts);
      });
    }, AUTO_UPDATE_CHECK_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, [refreshSteamGameBuild]);

  const installedModIds = useMemo(() => reportableItems.map((item) => item.id), [reportableItems]);

  const loadReportsBoard = useCallback(async () => {
    setBoardLoading(true);
    try {
      const [mySnap, counts] = await Promise.all([
        bridge.reports.myReports().catch(() => EMPTY_MY_REPORTS),
        bridge.reports.counts().catch(() => null),
      ]);
      setMyReportsSnapshot(mySnap);
      if (counts) setReportCounts(counts);

      if (myReportsOnly) {
        setBoardReports(mySnap.reports);
        setBoardOffline(mySnap.offline);
        return;
      }

      if (reportScope === "installed" && installedModIds.length === 0) {
        setBoardReports([]);
        setBoardOffline(networkOffline);
        return;
      }

      if (reportScope === "mod" && !reportSelectedModId) {
        setBoardReports([]);
        setBoardOffline(networkOffline);
        return;
      }

      const page = await bridge.reports.list({
        subject:
          reportScope === "launcher"
            ? "launcher"
            : reportScope === "mod" || reportScope === "installed"
              ? "mod"
              : null,
        modId: reportScope === "mod" ? reportSelectedModId : null,
        modIds: reportScope === "installed" ? installedModIds : null,
        includeGameBugs: showGameBugs,
        suggestionsOnly: reportScope === "suggestion",
        sort: "newest",
        page: 1,
        pageSize: 50,
      });
      setBoardReports(page.items);
      setBoardOffline(Boolean(page.offline));
    } catch {
      setBoardOffline(true);
    } finally {
      setBoardLoading(false);
    }
  }, [
    myReportsOnly,
    reportScope,
    reportSelectedModId,
    installedModIds,
    showGameBugs,
    networkOffline,
  ]);

  useEffect(() => {
    if (activePage !== "reports") return;
    void loadReportsBoard();
  }, [activePage, reportsRefreshTick, loadReportsBoard]);

  const handleFlushOutbox = useCallback(async () => {
    if (outboxFlushInFlightRef.current) return;
    outboxFlushInFlightRef.current = true;
    setFlushingOutbox(true);
    try {
      const result = await bridge.reports.flushOutbox();
      setQueuedSupport(result.remainingSupport);
      const [mySnap, counts] = await Promise.all([
        bridge.reports.myReports().catch(() => null),
        bridge.reports.counts().catch(() => null),
      ]);
      if (mySnap) setMyReportsSnapshot(mySnap);
      if (counts) setReportCounts(counts);
      if (activePage === "reports") {
        await loadReportsBoard();
      }
    } finally {
      outboxFlushInFlightRef.current = false;
      setFlushingOutbox(false);
    }
  }, [activePage, loadReportsBoard]);

  const handleCancelQueuedSubmission = useCallback(async (queueId: string) => {
    try {
      const next = await bridge.reports.cancelQueued(queueId);
      setMyReportsSnapshot((prev) => ({ ...prev, queued: next.reports }));
      setQueuedSupport(next.support);
    } catch {
      // Keep current snapshot on cancellation error.
    }
  }, []);

  // "Verify and send": one queued item with a fresh quick-check token. The queue the answer
  // brings is the new truth; a sent report also refreshes the board and the counts.
  const applySendQueuedResult = useCallback(
    async (result: SendQueuedResult) => {
      setMyReportsSnapshot((prev) => ({ ...prev, queued: result.snapshot.reports }));
      setQueuedSupport(result.snapshot.support);
      if (result.outcome === "sent") {
        const [mySnap, counts] = await Promise.all([
          bridge.reports.myReports().catch(() => null),
          bridge.reports.counts().catch(() => null),
        ]);
        if (mySnap) setMyReportsSnapshot(mySnap);
        if (counts) setReportCounts(counts);
        if (activePage === "reports") {
          await loadReportsBoard();
        }
      }
      return result;
    },
    [activePage, loadReportsBoard],
  );

  const handleSendQueuedReport = useCallback(
    async (queueId: string, turnstileToken: string) =>
      applySendQueuedResult(await bridge.reports.sendQueued(queueId, turnstileToken)),
    [applySendQueuedResult],
  );

  const handleSendQueuedSupport = useCallback(
    async (queueId: string, turnstileToken: string) =>
      applySendQueuedResult(await bridge.support.sendQueued(queueId, turnstileToken)),
    [applySendQueuedResult],
  );

  // In a plain browser (no real window) the quick check passes without loading its frame.
  const humanCheckStandIn = bridge.kind === "mock";

  // Auto-flush queued reports and support requests once on startup (when online)
  // and whenever the OS transitions from offline back to online (F8, F9, F15).
  const hasQueuedSubmissions =
    myReportsSnapshot.queued.length > 0 || queuedSupport.length > 0;
  useEffect(() => {
    const cameBackOnline = prevNetworkOfflineRef.current && !networkOffline;
    prevNetworkOfflineRef.current = networkOffline;

    if (networkOffline || !hasQueuedSubmissions) return;

    if (!startupOutboxFlushedRef.current || cameBackOnline) {
      startupOutboxFlushedRef.current = true;
      void handleFlushOutbox();
    }
  }, [networkOffline, hasQueuedSubmissions, handleFlushOutbox]);

  const handleOpenSimilarReport = useCallback(
    (reportId: string) => {
      const existing =
        boardReports.find((item) => item.id === reportId) ??
        myReportsSnapshot.reports.find((item) => item.id === reportId);
      if (existing) {
        setOpenReport(existing);
        return;
      }
      void bridge.reports
        .list({ page: 1, pageSize: 50, includeGameBugs: true })
        .then((page) => {
          const found = page.items.find((item) => item.id === reportId);
          if (found) setOpenReport(found);
        })
        .catch(() => {});
    },
    [boardReports, myReportsSnapshot.reports],
  );

  const handleMeTooReport = useCallback(async (reportId: string) => {
    const result = await bridge.reports.meToo(reportId);
    setBoardReports((prev) =>
      prev.map((item) =>
        item.id === reportId ? { ...item, meTooCount: result.meTooCount } : item,
      ),
    );
    setOpenReport((prev) =>
      prev && prev.id === reportId ? { ...prev, meTooCount: result.meTooCount } : prev,
    );
    setMyReportsSnapshot((prev) => ({
      ...prev,
      reports: prev.reports.map((item) =>
        item.id === reportId ? { ...item, meTooCount: result.meTooCount } : item,
      ),
      meTooIds: prev.meTooIds.includes(reportId)
        ? prev.meTooIds
        : [...prev.meTooIds, reportId],
    }));
  }, []);

  const handleFlagReport = useCallback(async (reportId: string, reason: string) => {
    const result = await bridge.reports.flag(reportId, reason);
    if (result.outcome === "flagged") {
      setMyReportsSnapshot((prev) => ({
        ...prev,
        flaggedIds: prev.flaggedIds.includes(reportId)
          ? prev.flaggedIds
          : [...prev.flaggedIds, reportId],
      }));
    }
    return result;
  }, []);

  const handleOpenNewReport = useCallback(
    (modId?: string, subject: ReportSubject = "mod", kind: "bug" | "suggestion" = "bug") => {
      setOpenReport(null);
      setSupportOpen(false);
      setReportFormInitialSubject(subject);
      setReportFormInitialKind(kind);
      setReportFormInitialModId(subject === "mod" ? (modId ?? null) : null);
      setReportFormKey((prev) => prev + 1);
      setReportFormOpen(true);
    },
    [],
  );

  const handleCloseReportForm = useCallback(() => {
    void bridge.reports.clearDraftAttachments().catch(() => {});
    setReportFormOpen(false);
  }, []);

  const handleFindSimilarReports = useCallback(
    (target: SimilarReportsTarget, query: string) =>
      bridge.reports.findSimilar(target, query),
    [],
  );

  const handlePickReportAttachments = useCallback(
    (kind: "image" | "clip") => bridge.reports.pickAttachments(kind),
    [],
  );

  const handleRemoveDraftAttachment = useCallback(
    (id: string) => bridge.reports.removeDraftAttachment(id),
    [],
  );

  const handleClearDraftAttachments = useCallback(
    () => bridge.reports.clearDraftAttachments(),
    [],
  );

  const handlePrepareRecentLog = useCallback(
    () => bridge.reports.prepareRecentLog(),
    [],
  );

  const handlePrepareLauncherLog = useCallback(
    () => bridge.reports.prepareLauncherLog(),
    [],
  );

  const handleSubmitBugReport = useCallback(
    async (input: Parameters<typeof bridge.reports.submit>[0]) => {
      const res = await bridge.reports.submit(input);
      if (res.outcome === "submitted" || res.outcome === "queued") {
        countUse("report");
        void Promise.all([
          bridge.reports.myReports().catch(() => null),
          bridge.reports.counts().catch(() => null),
        ]).then(([snap, counts]) => {
          if (snap) setMyReportsSnapshot(snap);
          if (counts) setReportCounts(counts);
        });
      }
      return res;
    },
    [],
  );

  const handleReportFormDone = useCallback(
    ({
      outcome,
      subject,
      modId,
      isSuggestion,
    }: {
      outcome: "submitted" | "queued";
      id: string;
      subject: ReportSubject;
      modId: string | null;
      isSuggestion: boolean;
    }) => {
      setReportFormOpen(false);
      setOpenListingId(null);
      setOpenNewsId(null);
      setActivePage("reports");
      if (outcome === "queued") {
        setMyReportsOnly(true);
        setReportsFlashNotice({
          text:
            isSuggestion
              ? "Offline. Suggestion saved to send when Redline reconnects."
              : "Offline. Report saved to send when Redline reconnects.",
          queued: true,
        });
      } else {
        setMyReportsOnly(false);
        if (subject === "launcher") {
          if (
            reportScope === "mod" ||
            reportScope === "installed" ||
            reportScope === "suggestion"
          ) {
            setReportScope("launcher");
          }
        } else if (subject === "suggestion") {
          if (
            reportScope === "mod" ||
            reportScope === "installed" ||
            reportScope === "launcher"
          ) {
            setReportScope("suggestion");
          }
        } else if (reportScope === "mod" && modId) {
          setReportSelectedModId(modId);
        }
        setReportsFlashNotice({
          text:
            isSuggestion
              ? "Thanks, your suggestion was sent"
              : "Report posted to the board.",
          queued: false,
        });
      }
      setReportsRefreshTick((prev) => prev + 1);
    },
    [reportScope],
  );

  const handleLoadReportAttachmentPreview = useCallback(
    (attachmentId: string) => bridge.reports.getAttachmentPreview(attachmentId),
    [],
  );

  const handleLoadReportAttachmentPoster = useCallback(
    (attachmentId: string) => bridge.reports.loadAttachmentPoster(attachmentId),
    [],
  );

  const handleLoadReportClip = useCallback(
    (attachmentId: string) => bridge.reports.loadClip(attachmentId),
    [],
  );

  const handleSaveReportAttachment = useCallback(
    (attachmentId: string) => bridge.reports.saveAttachment(attachmentId),
    [],
  );

  const handleSubmitSupport = useCallback(
    async (input: Parameters<typeof bridge.support.submit>[0]) => {
      const res = await bridge.support.submit(input);
      if (res.outcome === "queued") {
        const list = await bridge.support.listQueued().catch(() => null);
        if (list) setQueuedSupport(list);
      }
      return res;
    },
    [],
  );

  const handleOpenSupport = useCallback(() => {
    setSettingsOpen(false);
    setOpenReport(null);
    setReportFormOpen(false);
    setSupportOpen(true);
  }, []);

  const handleCloseSupport = useCallback(() => {
    setSupportOpen(false);
  }, []);

  const handleCloseReportDetail = useCallback(() => {
    setOpenReport(null);
  }, []);

  const pages: PageEntry[] = useMemo(() => {
    const base: PageEntry[] = [
      { id: "home", name: "Home", icon: Home },
      {
        id: "my-mods",
        name: "My Mods",
        icon: LayoutGrid,
        count: waitingUpdateCount > 0 ? waitingUpdateCount : undefined,
      },
      { id: "browse", name: "Browse", icon: Compass },
      { id: "reports", name: "Reports", icon: MessageSquare },
      { id: "openrh", name: "OpenRH", icon: SquareTerminal },
    ];
    return base;
  }, [waitingUpdateCount]);

  const handleToggleFavourite = useCallback((modId: string, favourite: boolean) => {
    setFavouritesList((prev) => {
      if (favourite) {
        return prev.includes(modId) ? prev : [...prev, modId];
      }
      return prev.filter((id) => id !== modId);
    });
    void bridge.favourites
      .set(modId, favourite)
      .then((saved) => setFavouritesList(saved))
      .catch(() => {
        void bridge.favourites.list().then(setFavouritesList).catch(() => {});
      });
  }, []);

  const handleSetPackEnabled = useCallback(
    (packId: string, enabled: boolean) => {
      const pack = allListings.find((item) => item.id === packId && item.kind === "pack");
      if (!pack) return;
      const packState = resolvePackInstalledState(
        pack,
        allListings,
        installedById,
        readyGameBuild,
        installingMap,
        installedPacks,
      );
      if (packState.installedPartIds.length === 0) return;

      if (!enabled) {
        const affected = findAffectedInstalledPacks(
          packState.installedPartIds,
          allListings,
          installedById,
          pack.id,
          installedPacks,
        );
        if (affected.length > 0) {
          setSharedPartPrompt({
            title: "Disable part?",
            affectedPackTitles: affected.map((item) => item.title),
            onProceed: () => {
              void executeSetManyEnabled(packState.installedPartIds, false, pack.id);
            },
          });
          return;
        }
      }

      void executeSetManyEnabled(packState.installedPartIds, enabled, pack.id);
    },
    [
      allListings,
      installedById,
      installedPacks,
      readyGameBuild,
      installingMap,
      executeSetManyEnabled,
    ],
  );

  // Mods switch through the profile, overlays through their manifest; both answer the same way.
  // With `askOnClash` an overlay in the way is asked about; without it the refusal names it.
  // Redline's own copy of an overlay is gone (an antivirus program, most likely) and without its
  // list of files nothing can be switched. The same version brings the copy back.
  const restoreCopyAndSwitch = useCallback(
    async (id: string, enabled: boolean, gone: OverlayActionResult): Promise<OverlayActionResult> => {
      const version = gone.snapshot.overlays.find((entry) => entry.id === id)?.version;
      const failed = (why: string, snapshot: InstalledModsSnapshot): OverlayActionResult => ({
        outcome: "error",
        reason: `Redline's own copy is gone, maybe taken by an antivirus program, and couldn't be downloaded again. ${why} Update or install it from its page, then try again.`,
        snapshot,
      });
      if (!version || version === "unknown") {
        return failed("Redline doesn't know which version this is.", gone.snapshot);
      }
      setInstallingMap((prev) => ({
        ...prev,
        [id]: { modId: id, stage: "downloading", percent: 0 },
      }));
      try {
        const restored = await bridge.mods.installOverlay(
          id,
          version,
          defenderPref.enabled ? "scan" : "withoutScan",
          false,
        );
        if (restored.outcome === "installed") return await bridge.mods.setOverlayEnabled(id, enabled);
        if (restored.outcome === "gameRunning") {
          return { outcome: "gameRunning", snapshot: restored.snapshot };
        }
        return failed("reason" in restored ? restored.reason : "", restored.snapshot);
      } finally {
        setInstallingMap((prev) => withoutKey(prev, id));
      }
    },
    [defenderPref.enabled],
  );

  const setEnabledById = useCallback(
    async (id: string, enabled: boolean, askOnClash = false) => {
      const before = displacementRef.current.items;
      const isOverlay = extraKindsRef.current.get(id) === "overlay";
      let result = isOverlay
        ? await bridge.mods.setOverlayEnabled(id, enabled)
        : await bridge.mods.setEnabled(id, enabled);
      if (result.outcome === "copyMissing") {
        result = await restoreCopyAndSwitch(id, enabled, result);
      }
      setModsSnapshot(result.snapshot);
      if (result.outcome === "conflict" && result.conflictWith) {
        const otherId = result.conflictWith;
        if (askOnClash) {
          offerClashRef.current(id, otherId, () => void setEnabledById(id, true).catch(() => {}));
          return result;
        }
        const other = titleOf(otherId);
        result = {
          ...result,
          reason: `${describeClash(titleOf(id), other)} Turn off ${other} first.`,
        };
      }
      if (
        result.outcome === "conflict" ||
        result.outcome === "error" ||
        result.outcome === "copyMissing"
      ) {
        const reason = result.reason;
        setSwitchErrors((prev) => ({ ...prev, [id]: reason }));
        switchNoticeSeqRef.current += 1;
        setSwitchNotice({
          id: `switch-${switchNoticeSeqRef.current}`,
          listingId: id,
          message: `${titleOf(id)} couldn't be turned ${enabled ? "on" : "off"}. ${reason}`,
        });
      } else {
        setSwitchNotice((prev) => (prev?.listingId === id ? null : prev));
        setSwitchErrors((prev) => {
          if (!(id in prev)) return prev;
          const next = { ...prev };
          delete next[id];
          return next;
        });
        if (enabled && !isOverlay) await switchOffDisplacedParts(before, result, [id], id);
        // Switching an overlay off saves the player's changed files for the next switch-on.
        const keptNotice = isOverlay && !enabled ? describeKeptFiles(keptFilesOf(result)) : null;
        if (keptNotice) {
          setDefenderNotices((prev) => withNotice(withoutKey(prev, id), id, keptNotice));
        }
      }
      return result;
    },
    [restoreCopyAndSwitch, switchOffDisplacedParts, titleOf],
  );

  // Two overlays need the same file: name both and offer to switch the other one off, with
  // whatever needs it, before trying again. Cancel leaves everything as it is.
  const offerClash = useCallback(
    (id: string, otherId: string, retry: () => void) => {
      const { items, listings } = displacementRef.current;
      const other = titleOf(otherId);
      const clash = describeClash(titleOf(id), other);
      const dependents = findDependentsOf(
        otherId,
        listings,
        presenceFrom(linkedItemsById(items)),
        { onlyEnabled: true },
      );
      setListPrompt({
        title: `Turn off ${other}?`,
        intro:
          dependents.length > 0
            ? `${clash} These need ${other} and will be turned off too:`
            : `${clash} Turn off ${other} to use ${titleOf(id)}.`,
        items: dependents.map((item) => item.title),
        confirmLabel: dependents.length > 0 ? "Turn off all" : "Turn off",
        onProceed: () => {
          void (async () => {
            for (const target of [...dependents.map((item) => item.id).reverse(), otherId]) {
              const result = await setEnabledById(target, false);
              if (result.outcome === "ok") continue;
              const reason =
                result.outcome === "gameRunning" ? "Close the game first." : result.reason;
              setSwitchErrors((prev) => ({ ...prev, [id]: reason }));
              return;
            }
            retry();
          })().catch(() => void refreshMods());
        },
      });
    },
    [refreshMods, setEnabledById, titleOf],
  );
  offerClashRef.current = offerClash;

  const handleToggleMod = useCallback(
    (id: string, enabled: boolean) => {
      // A mod Redline does not know has no listing, packs or dependencies, even when its file
      // wears a listing's id: it is only switched.
      if (installedItems.some((item) => item.id === id && item.listingId === null)) {
        void setEnabledById(id, enabled).catch(() => void refreshMods());
        return;
      }

      const pack = allListings.find((item) => item.id === id && item.kind === "pack");
      if (pack) {
        handleSetPackEnabled(id, enabled);
        return;
      }

      const listing = allListings.find((item) => item.id === id);
      const lookup = presenceFrom(installedById);

      // Switching on something that needs other listings: install or switch those on first.
      if (listing && enabled) {
        const plan = planRequiredDependencies(id, allListings, lookup);
        const tooNew = plan.toInstall.filter((item) => needsNewerRedline(item, launcherVersion));
        if (tooNew.length > 0) {
          setSwitchErrors((prev) => ({ ...prev, [id]: newerRedlineReason(tooNew) }));
          return;
        }
        if (planHasWork(plan)) {
          setListPrompt({
            title: "Turn on what this needs?",
            intro: `${listing.title} needs:`,
            items: [
              ...plan.toInstall.map((item) => `${item.title} (install and turn on)`),
              ...plan.toEnable.map((item) => `${item.title} (turn on)`),
            ],
            confirmLabel: "Turn on all",
            onProceed: () => startChain(buildEnableChain(listing, plan)),
          });
          return;
        }
      }

      // Switching off something other switched-on listings need: name them and turn them off too.
      if (listing && !enabled) {
        const dependents = findDependentsOf(id, allListings, lookup, { onlyEnabled: true });
        if (dependents.length > 0) {
          setListPrompt({
            title: `Turn off ${listing.title}?`,
            intro: "These need it and will be turned off too:",
            items: dependents.map((item) => item.title),
            confirmLabel: "Turn off all",
            onProceed: () => {
              void (async () => {
                // What stays on still needs this, so this stays on with it.
                await switchOffWithDependents(
                  id,
                  dependents,
                  async (target) => (await setEnabledById(target, false)).outcome === "ok",
                );
              })().catch(() => void refreshMods());
            },
          });
          return;
        }
      }

      if (!enabled) {
        const affected = findAffectedInstalledPacks(
          [id],
          allListings,
          installedById,
          undefined,
          installedPacks,
        );
        if (affected.length > 0) {
          setSharedPartPrompt({
            title: "Disable part?",
            affectedPackTitles: affected.map((item) => item.title),
            onProceed: () => {
              void setEnabledById(id, false).catch(() => void refreshMods());
            },
          });
          return;
        }
      }

      void setEnabledById(id, enabled, true).catch(() => {
        void refreshMods();
      });
    },
    [
      allListings,
      installedById,
      installedItems,
      installedPacks,
      handleSetPackEnabled,
      launcherVersion,
      refreshMods,
      setEnabledById,
      startChain,
    ],
  );

  const markExtrasAsked = useCallback((id: string) => {
    setAskedExtras((prev) => {
      const next = extrasAsked(prev, id);
      if (next !== prev) saveExtrasAsked(next);
      return next;
    });
  }, []);

  // What a mod's creator recommends with it, when that is OpenRH or needs it. OpenRH is for Windows.
  const planOpenRhExtras = useCallback(
    (id: string) => {
      if (isLinux) return null;
      const extras = planRecommendedWith(
        id,
        OPENRH_LISTING_ID,
        allListings,
        presenceFrom(installedById),
      );
      return extras?.toInstall.some((item) => needsNewerRedline(item, launcherVersion))
        ? null
        : extras;
    },
    [allListings, installedById, isLinux, launcherVersion],
  );

  const handleRequestInstall = useCallback(
    (modId: string, version: string | null) => {
      const isAlreadyInstalled = installedById.has(modId);
      countUse(isAlreadyInstalled ? "update" : "install");
      const listing = allListings.find((item) => item.id === modId);
      if (listing?.packOnly) {
        // Its page offers no Install, and Rust refuses it too: this is the last guard.
        setInstallErrors((prev) => ({
          ...prev,
          [modId]: "This is part of a pack. Install the pack to get it.",
        }));
        return;
      }
      if (listing && needsNewerRedline(listing, launcherVersion)) {
        setInstallErrors((prev) => ({ ...prev, [modId]: newerRedlineReason([listing]) }));
        return;
      }
      if (listing && listing.kind !== "pack") {
        const plan = planRequiredDependencies(modId, allListings, presenceFrom(installedById));
        const tooNew = plan.toInstall.filter((item) => needsNewerRedline(item, launcherVersion));
        if (tooNew.length > 0) {
          setInstallErrors((prev) => ({ ...prev, [modId]: newerRedlineReason(tooNew) }));
          return;
        }
        if (plan.missingFromCatalogue.length > 0) {
          setInstallErrors((prev) => ({
            ...prev,
            [modId]: `${listing.title} needs something that is no longer in the mods list.`,
          }));
          return;
        }
        if (plan.onlyInPacks.length > 0) {
          setInstallErrors((prev) => ({
            ...prev,
            [modId]: `${listing.title} needs ${plan.onlyInPacks
              .map((item) => item.title)
              .join(", ")}, which only comes with a pack.`,
          }));
          return;
        }
        const needs = [
          ...plan.toInstall.map((item) => `${item.title} (install and turn on)`),
          ...plan.toEnable.map((item) => `${item.title} (turn on)`),
        ];
        // It works alone but does more with OpenRH: asked at every install, once at an update.
        const extras = planOpenRhExtras(modId);
        const partUpdates = waitingHiddenParts(
          listing,
          allListings,
          installedById,
          readyGameBuild,
        ).map((item) => item.part);
        if (partUpdates.length > 0 || (extras && onlyHiddenParts(extras))) {
          // OpenRH is here already: the mod's own part for it simply comes along.
          const along: RequiredDependencyPlan = {
            toInstall: [
              ...partUpdates,
              ...(extras && onlyHiddenParts(extras) ? extras.toInstall : []),
            ],
            toEnable: extras && onlyHiddenParts(extras) ? extras.toEnable : [],
            missingFromCatalogue: [],
            onlyInPacks: [],
          };
          queueOrStartTarget(
            { kind: "chain", chain: buildInstallChain(listing, version, plan, along) },
            isAlreadyInstalled,
          );
          return;
        }
        if (extras && (!isAlreadyInstalled || !askedExtras.has(modId))) {
          const start = (withExtras: boolean) => {
            markExtrasAsked(modId);
            countUse(withExtras ? "with_openrh" : "without_openrh");
            queueOrStartTarget(
              withExtras || listing.kind !== "mod" || planHasWork(plan)
                ? {
                    kind: "chain",
                    chain: buildInstallChain(listing, version, plan, withExtras ? extras : null),
                  }
                : { kind: "mod", modId, version },
              isAlreadyInstalled,
            );
          };
          setListPrompt({
            title: "Runs better with OpenRH",
            intro: `${listing.title} works on its own, but some of its features need OpenRH. Redline can add it now:`,
            items: [
              ...needs,
              ...extras.toInstall
                .filter((item) => !isHiddenPart(item))
                .map((item) => `${item.title} (install and turn on)`),
              ...extras.toEnable
                .filter((item) => !isHiddenPart(item))
                .map((item) => `${item.title} (turn on)`),
            ].filter((item, index, all) => all.indexOf(item) === index),
            confirmLabel: isAlreadyInstalled ? "Update and add OpenRH" : "Install with OpenRH",
            onProceed: () => start(true),
            other: { label: "Without OpenRH", onProceed: () => start(false) },
          });
          return;
        }
        // A tool, an overlay, or anything with unmet requirements goes through a chain.
        if (listing.kind !== "mod" || planHasWork(plan)) {
          const chain = buildInstallChain(listing, version, plan);
          const proceed = () => queueOrStartTarget({ kind: "chain", chain }, isAlreadyInstalled);
          if (planHasWork(plan)) {
            setListPrompt({
              title: "Install what this needs?",
              intro: `${listing.title} needs:`,
              items: needs,
              confirmLabel: "Install and turn on",
              onProceed: proceed,
            });
          } else {
            proceed();
          }
          return;
        }
      }
      queueOrStartTarget({ kind: "mod", modId, version }, isAlreadyInstalled);
    },
    [
      allListings,
      askedExtras,
      installedById,
      launcherVersion,
      markExtrasAsked,
      planOpenRhExtras,
      queueOrStartTarget,
      readyGameBuild,
    ],
  );

  const handleRequestInstallPack = useCallback(
    (packId: string, partIds: string[]) => {
      const hasAnyInstalled = partIds.some((id) => installedById.has(id));
      countUse(hasAnyInstalled ? "update" : "install");
      const pack = allListings.find((item) => item.id === packId && item.kind === "pack");
      if (pack) {
        const plan = planPackRequiredDependencies(
          packId,
          partIds,
          allListings,
          presenceFrom(installedById),
        );
        const tooNew = [
          pack,
          ...allListings.filter((item) => partIds.includes(item.id)),
          ...plan.toInstall,
        ].filter((item) => needsNewerRedline(item, launcherVersion));
        if (tooNew.length > 0) {
          setInstallErrors((prev) => ({ ...prev, [packId]: newerRedlineReason(tooNew) }));
          return;
        }
        if (plan.missingFromCatalogue.length > 0) {
          setInstallErrors((prev) => ({
            ...prev,
            [packId]: `${pack.title} needs something that is no longer in the mods list.`,
          }));
          return;
        }
        if (plan.onlyInPacks.length > 0) {
          setInstallErrors((prev) => ({
            ...prev,
            [packId]: `${pack.title} needs ${plan.onlyInPacks
              .map((item) => item.title)
              .join(", ")}, which only comes with a pack.`,
          }));
          return;
        }
        if (planHasWork(plan)) {
          const chain = buildPackInstallChain(pack, partIds, plan);
          setListPrompt({
            title: "Install what this needs?",
            intro: `${pack.title} needs:`,
            items: [
              ...plan.toInstall.map((item) => `${item.title} (install and turn on)`),
              ...plan.toEnable.map((item) => `${item.title} (turn on)`),
            ],
            confirmLabel: "Install and turn on",
            onProceed: () => queueOrStartTarget({ kind: "chain", chain }, hasAnyInstalled),
          });
          return;
        }
      }
      queueOrStartTarget({ kind: "pack", packId, partIds }, hasAnyInstalled);
    },
    [allListings, installedById, launcherVersion, queueOrStartTarget],
  );

  const handleUpdateModOrPack = useCallback(
    (id: string, version: string) => {
      const pack = allListings.find((item) => item.id === id && item.kind === "pack");
      if (pack) {
        const packState = resolvePackInstalledState(
          pack,
          allListings,
          installedById,
          readyGameBuild,
          installingMap,
          installedPacks,
        );
        // The installer needs every required part named or already here, so a required part
        // that is missing comes with the update (the page's "Install missing parts" does the same).
        const partIds =
          packState.installedPartIds.length > 0
            ? [...packState.installedPartIds, ...packState.missingRequiredPartIds]
            : pack.parts.filter((part) => part.required).map((part) => part.modId);
        handleRequestInstallPack(pack.id, partIds);
        return;
      }
      const listing = allListings.find((item) => item.id === id);
      if (listing?.packOnly) {
        // Never installed on its own, not even as an update: the pack that shows it does it.
        const shown = resolveShownPacks(allListings, installedById, installedPacks);
        const owner = allListings.find(
          (item) =>
            shown.has(item.id) && item.parts.some((part) => part.modId === id),
        );
        if (owner) handleRequestInstallPack(owner.id, [id]);
        return;
      }
      const installed = installedById.get(id);
      if (listing && installed) {
        const parts = waitingHiddenParts(listing, allListings, installedById, readyGameBuild);
        const own = resolveInstalledUpdate(installed, listing, readyGameBuild, allListings);
        if (parts.length > 0 && !own.updateWaiting) {
          // Only the hidden part is behind: the mod itself is not downloaded again.
          const plan = planOnly(parts.map((item) => item.part));
          queueOrStartTarget({ kind: "chain", chain: buildExtrasChain(listing, plan) }, true);
          return;
        }
      }
      handleRequestInstall(id, version);
    },
    [
      allListings,
      installedById,
      installedPacks,
      readyGameBuild,
      installingMap,
      handleRequestInstallPack,
      handleRequestInstall,
      queueOrStartTarget,
    ],
  );

  const handleRequestRemove = useCallback(
    (listing: CatalogueListing, isLocalOnly: boolean) => {
      if (isLocalOnly) {
        void executeRemove(listing.id, true);
        return;
      }
      if (listing.kind === "pack") {
        const packState = resolvePackInstalledState(
          listing,
          allListings,
          installedById,
          readyGameBuild,
          installingMap,
          installedPacks,
        );
        const targets = packState.installedPartIds;
        if (targets.length === 0) return;

        const affected = findAffectedInstalledPacks(
          targets,
          allListings,
          installedById,
          listing.id,
          installedPacks,
        );
        if (affected.length > 0) {
          setSharedPartPrompt({
            title: "Remove part?",
            affectedPackTitles: affected.map((item) => item.title),
            onProceed: () => {
              void executeRemoveMany(targets, listing.id);
            },
          });
          return;
        }
        void executeRemoveMany(targets, listing.id);
        return;
      }

      // Removing something other installed listings need: name them and remove them too.
      const dependents = findDependentsOf(
        listing.id,
        allListings,
        presenceFrom(installedById),
      );
      if (dependents.length > 0) {
        setListPrompt({
          title: `Remove ${listing.title}?`,
          intro: "These need it and will be removed too:",
          items: dependents.map((item) => item.title),
          confirmLabel: "Remove all",
          onProceed: () => {
            void (async () => {
              for (const dependent of [...dependents].reverse()) {
                await executeRemove(dependent.id, false);
              }
              await executeRemove(listing.id, isLocalOnly);
            })();
          },
        });
        return;
      }

      const affected = findAffectedInstalledPacks(
        [listing.id],
        allListings,
        installedById,
        undefined,
        installedPacks,
      );
      if (affected.length > 0) {
        setSharedPartPrompt({
          title: "Remove part?",
          affectedPackTitles: affected.map((item) => item.title),
          onProceed: () => {
            void executeRemove(listing.id, isLocalOnly);
          },
        });
        return;
      }
      void executeRemove(listing.id, isLocalOnly);
    },
    [
      allListings,
      installedById,
      installedPacks,
      readyGameBuild,
      installingMap,
      executeRemoveMany,
      executeRemove,
    ],
  );

  const handleConfirmDefenderPrompt = useCallback(() => {
    if (!defenderPrompt) return;
    const target = defenderPrompt;
    const scan = defenderTick;
    setDefenderPrompt(null);
    void bridge.mods
      .setDefenderPreference(scan)
      .then((saved) => {
        setDefenderPref(saved);
        if (target.kind === "mod") {
          void executeInstall(target.modId, target.version, saved.enabled);
        } else if (target.kind === "pack") {
          void executeInstallPack(target.packId, target.partIds, saved.enabled);
        } else {
          void runChain(target.chain, saved.enabled ? "scan" : "withoutScan", saved.enabled);
        }
      })
      .catch(() => {
        setDefenderPref({ prompted: true, enabled: scan });
        if (target.kind === "mod") {
          void executeInstall(target.modId, target.version, scan);
        } else if (target.kind === "pack") {
          void executeInstallPack(target.packId, target.partIds, scan);
        } else {
          void runChain(target.chain, scan ? "scan" : "withoutScan", scan);
        }
      });
  }, [defenderPrompt, defenderTick, executeInstall, executeInstallPack, runChain]);

  useEffect(() => {
    if (!extrasPrompt || isLinux) {
      setExtrasExceptionFolders([]);
      return;
    }
    let cancelled = false;
    const targets = extrasPrompt.chain.steps.flatMap((step): DefenderExceptionTarget[] =>
      step.kind === "tool" || step.kind === "overlay"
        ? [{ kind: step.kind, id: step.listingId }]
        : [],
    );
    if (targets.length === 0) {
      setExtrasExceptionFolders([]);
      return;
    }
    void bridge.mods
      .getDefenderExceptionFolders(targets)
      .then((folders) => {
        if (!cancelled) setExtrasExceptionFolders(folders);
      })
      .catch(() => {
        if (!cancelled) setExtrasExceptionFolders([]);
      });
    return () => {
      cancelled = true;
    };
  }, [extrasPrompt, isLinux]);

  // The folders for the exception steps on the page of a mod Windows Defender stopped.
  const blockedError = openListingId ? (installErrors[openListingId] ?? null) : null;
  const blockedTarget = openListingId ? lastInstallAttempt[openListingId]?.target : undefined;
  useEffect(() => {
    setBlockedFolders([]);
    if (!openListingId || isLinux || !isDefenderBlock(blockedError)) return;
    let cancelled = false;
    const steps =
      blockedTarget?.kind === "chain"
        ? blockedTarget.chain.steps.map((step) => ({ id: step.listingId, kind: step.kind }))
        : [{ id: openListingId, kind: extraKindsRef.current.get(openListingId) ?? "mod" }];
    void bridge.mods
      .getDefenderExceptionFolders(
        steps.map(
          ({ id, kind }): DefenderExceptionTarget =>
            kind === "tool" || kind === "overlay" ? { kind, id } : { kind: "mod" },
        ),
      )
      .then((folders) => {
        if (!cancelled) setBlockedFolders(folders);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [openListingId, blockedError, blockedTarget, isLinux]);

  // The Defender heads-up for fresh tools and overlays: Scan & install, Install without scan, or Cancel.
  const handleExtrasScan = useCallback(() => {
    if (!extrasPrompt) return;
    const { chain } = extrasPrompt;
    setExtrasPrompt(null);
    void runChain(chain, "scan", defenderPref.enabled);
  }, [extrasPrompt, runChain, defenderPref.enabled]);

  const handleExtrasWithoutScan = useCallback(() => {
    if (!extrasPrompt) return;
    const { chain } = extrasPrompt;
    setExtrasPrompt(null);
    void runChain(chain, "withoutScan", defenderPref.enabled);
  }, [extrasPrompt, runChain, defenderPref.enabled]);

  const handleCloseGameAndApply = useCallback(async () => {
    if (!gameOpenPrompt) return;
    const action = gameOpenPrompt;
    setClosingGame(true);
    setCloseGameError(null);
    try {
      const result = await bridge.mods.closeGame();
      if (result.outcome === "stillRunning") {
        setCloseGameError(result.reason);
        return;
      }
      setGameOpenPrompt(null);
      await refreshMods();
      runQueuedGameAction(action);
    } catch (error) {
      setCloseGameError(
        typeof error === "string"
          ? error
          : "The game didn't close on its own. Close it and try again.",
      );
    } finally {
      setClosingGame(false);
    }
  }, [gameOpenPrompt, refreshMods, runQueuedGameAction]);

  const handleWaitUntilClosed = useCallback(() => {
    if (!gameOpenPrompt) return;
    setWaitingForClose(gameOpenPrompt);
    setGameOpenPrompt(null);
    setCloseGameError(null);
  }, [gameOpenPrompt]);

  const handleManualRefreshMods = useCallback(async () => {
    setRefreshingMods(true);
    try {
      await refreshMods();
      await refreshGameFolderFindings();
    } finally {
      setRefreshingMods(false);
    }
  }, [refreshMods, refreshGameFolderFindings]);

  const handlePauseInstall = useCallback((modId: string) => {
    void bridge.mods.pauseInstall(modId).catch(() => {});
  }, []);

  const handleResumeInstall = useCallback(
    (listingId: string, version?: string | null) => {
      const listing = allListings.find((item) => item.id === listingId);
      if (listing?.kind === "pack") {
        const prev = lastInstallAttempt[listingId];
        if (prev?.target.kind === "pack") {
          handleRequestInstallPack(listingId, prev.target.partIds);
          return;
        }
        const requiredIds = listing.parts
          .filter((part) => part.required)
          .map((part) => part.modId);
        handleRequestInstallPack(listingId, requiredIds);
        return;
      }
      const targetVersion = version ?? pausedDownloads[listingId]?.version ?? null;
      handleRequestInstall(listingId, targetVersion);
    },
    [
      allListings,
      lastInstallAttempt,
      pausedDownloads,
      handleRequestInstall,
      handleRequestInstallPack,
    ],
  );

  const handleCancelInstall = useCallback(
    (modId: string) => {
      setPausedDownloads((prev) => withoutKey(prev, modId));
      void bridge.mods
        .cancelInstall(modId)
        .then(() => refreshPausedDownloads())
        .catch(() => {});
    },
    [refreshPausedDownloads],
  );

  const handleCancelQueued = useCallback((id: string) => {
    setQueuedDownloads((prev) => {
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const handleOpenModsFolder = useCallback(() => {
    void bridge.mods.openModsFolder().catch(() => {});
  }, []);

  const handleRefreshCatalogue = useCallback(async () => {
    setRefreshingCatalogue(true);
    try {
      void refreshSteamGameBuild();
      const [next, counts, nextReportCounts] = await Promise.all([
        bridge.refreshCatalogue(),
        bridge.downloadCounts().catch(() => null),
        bridge.reports.counts().catch(() => null),
      ]);
      setCatalogueStatus(next);
      if (counts) setDownloadCounts(counts);
      if (nextReportCounts) setReportCounts(nextReportCounts);
    } finally {
      setRefreshingCatalogue(false);
    }
  }, [refreshSteamGameBuild]);

  const handleRetryCatalogue = useCallback(() => {
    setCatalogueStatus(null);
    void handleRefreshCatalogue();
  }, [handleRefreshCatalogue]);

  const handleNavigate = useCallback((pageId: string) => {
    setOpenListingId(null);
    setOpenNewsId(null);
    setOpenReport(null);
    setReportFormOpen(false);
    setSupportOpen(false);
    setActivePage(pageId);
    const page = COUNTED_PAGES[pageId];
    if (page) countUse(page);
  }, []);

  const persistUpdatePrefs = useCallback((next: UpdatePreferences) => {
    setUpdatePrefs(next);
    void bridge.mods
      .setUpdatePreferences(next)
      .then((saved) => setUpdatePrefs(saved))
      .catch(() => {
        void bridge.mods.updatePreferences().then(setUpdatePrefs).catch(() => {});
      });
  }, []);

  const handleChangeModAutoUpdateMode = useCallback(
    (listingId: string, mode: ModAutoUpdateMode) => {
      const nextOverrides = { ...updatePrefs.perModOverrides };
      if (mode === "global") {
        delete nextOverrides[listingId];
      } else {
        nextOverrides[listingId] = mode === "always";
      }
      persistUpdatePrefs({ ...updatePrefs, perModOverrides: nextOverrides });
    },
    [updatePrefs, persistUpdatePrefs],
  );

  const handleChangeSettings = useCallback((next: LauncherSettings) => {
    setSettings(next);
    setUiScaleSetting(next.uiScale);
    setSnapshot((prev) =>
      prev
        ? { ...prev, crashReports: next.crashReports, theme: next.theme ?? prev.theme }
        : prev,
    );
    void bridge.settings
      .set(next)
      .then((saved) => {
        setSettings(saved);
        setUiScaleSetting(saved.uiScale);
        setSnapshot((prev) =>
          prev
            ? { ...prev, crashReports: saved.crashReports, theme: saved.theme ?? prev.theme }
            : prev,
        );
      })
      .catch(() => {
        void bridge.settings
          .get()
          .then((saved) => {
            setSettings(saved);
            setUiScaleSetting(saved.uiScale);
          })
          .catch(() => {});
      });
  }, []);

  const handleChangeDefender = useCallback((enabled: boolean) => {
    setDefenderPref({ prompted: true, enabled });
    void bridge.mods
      .setDefenderPreference(enabled)
      .then((saved) => setDefenderPref(saved))
      .catch(() => {
        void bridge.mods.defenderPreference().then(setDefenderPref).catch(() => {});
      });
  }, []);

  const handleSavedMod = useCallback(
    () => void handleRefreshCatalogue(),
    [handleRefreshCatalogue],
  );

  const account = useAccount({
    ready: settingsLoaded,
    settings,
    updatePrefs,
    favourites: favouritesList,
    onFavouritesChanged: setFavouritesList,
    onChangeSettings: handleChangeSettings,
    onChangeUpdatePrefs: persistUpdatePrefs,
  });
  const accountId = account.account?.id ?? null;
  const creatorTools = useCreatorTools(account.account, handleSavedMod);
  const leaveGuard = creatorTools.leaving.guard;

  const listedModIds = useMemo(
    () => new Set((loadedCatalogue?.listings ?? []).map((listing) => listing.id)),
    [loadedCatalogue],
  );

  // Signing in or out changes which board reports are the player's own.
  useEffect(() => {
    setReportsRefreshTick((prev) => prev + 1);
  }, [accountId]);

  // Loadouts hold catalogue ids only. Tools have no on/off switch, so they are never part of one.
  const enabledCatalogueModIds = useMemo(
    () =>
      installedItems.flatMap((item) =>
        item.listingId !== null && item.enabled && extraKindsRef.current.get(item.id) !== "tool"
          ? [item.listingId]
          : [],
      ),
    [installedItems],
  );

  const handleApplyLoadout = useCallback(
    async (loadout: CloudLoadout): Promise<ApplyLoadoutResult> => {
      const wanted = new Set(loadout.enabledModIds);
      const switchable = displacementRef.current.items.filter(
        (item) => item.listingId !== null && extraKindsRef.current.get(item.id) !== "tool",
      );
      const missingModIds = loadout.enabledModIds
        .filter((id) => !switchable.some((item) => item.listingId === id))
        .map((id) => allListings.find((entry) => entry.id === id)?.title ?? id);
      const changes = [
        ...switchable.filter((item) => item.enabled && !wanted.has(item.listingId ?? "")),
        ...switchable.filter((item) => !item.enabled && wanted.has(item.listingId ?? "")),
      ];
      const fail = (error: string) => ({ appliedCount: 0, missingModIds, error });
      try {
        for (const item of changes) {
          const result = await setEnabledById(item.id, !item.enabled);
          if (result.outcome === "gameRunning") {
            return fail("Close the game first, then apply the loadout again.");
          }
          if (result.outcome === "conflict" || result.outcome === "error") {
            return fail(result.reason);
          }
        }
      } catch (error) {
        void refreshMods();
        return fail(typeof error === "string" ? error : "Could not apply that loadout.");
      }
      countUse("loadout");
      return { appliedCount: wanted.size - missingModIds.length, missingModIds };
    },
    [allListings, setEnabledById, refreshMods],
  );

  const handleEditReport = useCallback(
    async (reportId: string, patch: EditReportInput): Promise<BugReport> => {
      const updated = await account.editReport(reportId, patch);
      const merge = (item: BugReport): BugReport =>
        item.id === reportId
          ? {
              ...item,
              title: updated.title,
              description: updated.description,
              steps: updated.steps,
              authorDisplayName: updated.authorDisplayName,
              isSuggestion: Boolean(updated.isSuggestion),
              editedAt: updated.editedAt,
              updatedAt: updated.updatedAt,
            }
          : item;
      setOpenReport((prev) => (prev ? merge(prev) : prev));
      setBoardReports((prev) => prev.map(merge));
      setMyReportsSnapshot((prev) => ({ ...prev, reports: prev.reports.map(merge) }));
      return playerReportToBugReport(updated);
    },
    [account.editReport],
  );

  const handleCreatorReportChanged = useCallback((changed: CreatorReport) => {
    const merge = (item: BugReport) => mergeReport(item, changed);
    setOpenReport((prev) => (prev ? merge(prev) : prev));
    setBoardReports((prev) => prev.map(merge));
    setMyReportsSnapshot((prev) => ({ ...prev, reports: prev.reports.map(merge) }));
  }, []);

  const handleDeleteReport = useCallback(
    async (reportId: string) => {
      await account.deleteReport(reportId);
      const others = (item: BugReport) => item.id !== reportId;
      setOpenReport((prev) => (prev?.id === reportId ? null : prev));
      setBoardReports((prev) => prev.filter(others));
      setMyReportsSnapshot((prev) => ({ ...prev, reports: prev.reports.filter(others) }));
      setReportsRefreshTick((prev) => prev + 1);
    },
    [account.deleteReport],
  );

  const handleDismissNotice = useCallback(
    (id: string) => {
      setDismissedNoticeIds((prev) => new Set(prev).add(id));
      if (id.startsWith(EXTRAS_NOTICE)) markExtrasAsked(id.slice(EXTRAS_NOTICE.length));
    },
    [markExtrasAsked],
  );

  // A mod that updated itself never went through the question at Install, so it is said here, once.
  // What this launcher has, once a day: the counterpart to what is pressed.
  const signedIn = accountId !== null;
  const hasOpenRh = installedById.get(OPENRH_LISTING_ID)?.enabled ?? false;
  const hasKeptVersion = gameVersions.snapshot.kept.length > 0;
  const autoUpdateOn = updatePrefs.autoUpdateEnabled;
  useEffect(() => {
    if (!termsAccepted) return;
    if (signedIn) countUse("signed_in");
    if (hasOpenRh) countUse("has_openrh");
    if (hasKeptVersion) countUse("has_kept_version");
    if (autoUpdateOn) countUse("auto_update_on");
  }, [termsAccepted, signedIn, hasOpenRh, hasKeptVersion, autoUpdateOn]);

  const extrasNotice = useMemo(() => {
    for (const item of installedItems) {
      if (item.listingId === null || !item.enabled) continue;
      if (installingMap[item.listingId]) continue;
      const listing = allListings.find((entry) => entry.id === item.listingId);
      if (!listing || listing.kind !== "mod") continue;
      if (resolveInstalledUpdate(item, listing, readyGameBuild, allListings).updateWaiting) continue;
      const extras = planOpenRhExtras(listing.id);
      if (!extras) continue;
      // Said once; once more when OpenRH has come since then and only the mod's own part is missing.
      const partOnly = onlyHiddenParts(extras);
      const key = partOnly ? `${listing.id}#part` : listing.id;
      if (!askedExtras.has(key)) return { listing, extras, partOnly, key };
    }
    return null;
  }, [allListings, askedExtras, installedItems, installingMap, planOpenRhExtras, readyGameBuild]);

  const handleAddExtras = useCallback(() => {
    if (!extrasNotice) return;
    // Not marked as asked: when this download fails or is cancelled, the offer stays.
    const { listing, extras } = extrasNotice;
    setOpenListingId(listing.id);
    queueOrStartTarget({ kind: "chain", chain: buildExtrasChain(listing, extras) }, false);
  }, [extrasNotice, queueOrStartTarget]);

  // The offer above can be dismissed for good. The mod's own page keeps saying it: a hidden part
  // is shown nowhere else, so nobody could find out why the mod has no page in OpenRH.
  const missingOpenRhPart = useMemo(() => {
    const listing = allListings.find((entry) => entry.id === openListingId);
    if (!listing || listing.kind !== "mod" || !installedById.has(listing.id)) return null;
    const extras = planOpenRhExtras(listing.id);
    return extras && onlyHiddenParts(extras) ? { listing, extras } : null;
  }, [allListings, installedById, openListingId, planOpenRhExtras]);

  // "Check files" on an overlay's page: says that all is there, or offers to bring back what an
  // antivirus program took. Files the player changed are left alone.
  const handleCheckFiles = useCallback(
    async (listing: CatalogueListing) => {
      countUse("check_files");
      const { id, title } = listing;
      const say = (text: string) => setDefenderNotices((prev) => ({ ...prev, [id]: text }));
      const files = (count: number) => (count === 1 ? "1 file" : `${count} files`);
      const downloadAgain = (count: number) => {
        const installed = displacementRef.current.items.find((item) => item.id === id);
        const current = displacementRef.current.listings.find((item) => item.id === id);
        if (!installed || !current) {
          say(
            `${title} is no longer in the mods list, so ${files(count)} can't be downloaded again. You can still remove it.`,
          );
          return;
        }
        const same = current.versions.find(
          (entry) => entry.version === installed.version && entry.pulled === null,
        );
        setListPrompt({
          title: `Download ${title} again?`,
          intro: `${files(count)} can't be put back from Redline's own copy. An antivirus program may have taken them.`,
          items: [],
          confirmLabel: "Download again",
          onProceed: () => handleRequestInstall(id, same?.version ?? null),
        });
      };
      try {
        const check = await bridge.mods.checkOverlayFiles(id, false);
        if (check.needsDownload && check.missing.length === 0) {
          downloadAgain(check.total);
          return;
        }
        if (check.missing.length === 0) {
          const changed = check.changed.length;
          say(
            `Nothing is missing: all ${files(check.total)} are there.${
              changed > 0 ? ` You changed ${files(changed)}.` : ""
            }`,
          );
          return;
        }
        const isOff = displacementRef.current.items.some((item) => item.id === id && !item.enabled);
        if (isOff) {
          downloadAgain(check.missing.length);
          return;
        }
        const shown = check.missing.slice(0, 6);
        const more = check.missing.length - shown.length;
        setListPrompt({
          title: `Repair ${title}?`,
          intro: `${check.missing.length} of ${check.total} files ${
            check.missing.length === 1 ? "is" : "are"
          } gone. An antivirus program may have taken ${
            check.missing.length === 1 ? "it" : "them"
          }:`,
          items: more > 0 ? [...shown, `and ${more} more`] : shown,
          confirmLabel: "Repair",
          onProceed: () => {
            void bridge.mods
              .checkOverlayFiles(id, true)
              .then((after) => {
                if (after.missing.length > 0) downloadAgain(after.missing.length);
                else say(`Repaired: ${files(check.missing.length)} put back.`);
              })
              .catch((reason) => say(typeof reason === "string" ? reason : "The repair failed."));
          },
        });
      } catch (reason) {
        say(typeof reason === "string" ? reason : "The files could not be checked.");
      }
    },
    [handleRequestInstall],
  );

  const handleOpenFolder = useCallback((id: string) => {
    const kind = extraKindsRef.current.get(id);
    const opened =
      kind === "tool"
        ? bridge.mods.openToolFolder(id)
        : kind === "overlay"
          ? bridge.mods.openOverlayFolder()
          : bridge.mods.openModsFolder();
    void opened.catch(() => {});
  }, []);

  const handleToggleReportStack = useCallback((stackKey: string) => {
    setExpandedReportStacks((prev) => {
      const next = toggleExpandedStackKey(prev, stackKey);
      writePersistedExpandedStacks(next);
      return next;
    });
  }, []);

  const restartToUpdate = useCallback(() => {
    const version = launcherUpdate?.state === "available" ? launcherUpdate.version : "";
    setSettingsOpen(false);
    setInstallingUpdate({ version, error: null });
    window.setTimeout(() => {
      void bridge.updater.restartToInstall().catch((error: unknown) => {
        const message =
          typeof error === "string"
            ? error
            : error instanceof Error && error.message
              ? error.message
              : "Could not start the Redline update.";
        setInstallingUpdate({ version, error: message });
      });
    }, 350);
  }, [launcherUpdate]);

  const handleRestartToUpdate = useCallback(
    () => leaveGuard(restartToUpdate),
    [leaveGuard, restartToUpdate],
  );

  const handleSkipLauncherUpdate = useCallback(
    (version: string) => {
      setDismissedUpdatePromptVersion(version);
      handleChangeSettings({ ...settingsRef.current, skippedUpdateVersion: version });
    },
    [handleChangeSettings],
  );

  // Acts on a link once the catalogue is loaded (a cold start by a link must not race the
  // catalogue fetch; a cached or offline catalogue counts as loaded). It opens the same page
  // Browse opens, closing whatever else is in front, unless a form holds typed text or a question
  // is waiting: then it only says so. Nothing here installs, switches or removes anything.
  useEffect(() => {
    if (!linkRequest) return;
    const outcome = resolveDeepLink(linkRequest.modId, {
      catalogue:
        catalogueStatus === null
          ? { state: "loading" }
          : loadedCatalogue
            ? { state: "ready", listings: loadedCatalogue.listings }
            : { state: "failed" },
      gameBuild: readyGameBuild,
      setupInProgress: snapshot === null || needsFirstRun(snapshot),
      needsFinishing:
        changingFolder ||
        reportFormDirty ||
        supportFormDirty ||
        creatorTools.unsaved ||
        defenderPrompt !== null ||
        saveWarningPrompt !== null ||
        sharedPartPrompt !== null ||
        listPrompt !== null ||
        extrasPrompt !== null ||
        lowSpacePrompt !== null ||
        scanFailedPrompt !== null ||
        gameOpenPrompt !== null ||
        confirmAutoUpdateOpen,
    });
    if (outcome.action === "wait") return;
    setLinkRequest(null);
    if (outcome.action === "open") {
      setSettingsOpen(false);
      handleNavigate("browse");
      setOpenListingId(outcome.listingId);
    } else {
      setLinkNotice({ id: `deep-link-${linkRequest.seq}`, message: outcome.message });
    }
  }, [
    linkRequest,
    catalogueStatus,
    loadedCatalogue,
    snapshot,
    changingFolder,
    reportFormDirty,
    supportFormDirty,
    creatorTools.unsaved,
    defenderPrompt,
    saveWarningPrompt,
    sharedPartPrompt,
    listPrompt,
    extrasPrompt,
    lowSpacePrompt,
    scanFailedPrompt,
    gameOpenPrompt,
    confirmAutoUpdateOpen,
    handleNavigate,
  ]);

  // Signed catalogue notices and local launcher ones, most severe first, in one list (F12).
  const frameNotices = useMemo<FrameNotice[]>(() => {
    const list: FrameNotice[] = [];
    // First, as the answer to what was just pressed. The mod's own page says it already.
    if (switchNotice && switchNotice.listingId !== openListingId) {
      list.push({
        id: switchNotice.id,
        level: "warning",
        message: switchNotice.message,
        dismissible: true,
      });
    }
    (loadedCatalogue?.status ?? []).forEach((item, index) => {
      list.push({
        id: `status-${index}-${item.level}-${item.message}`,
        level: item.level,
        message: item.message,
        until: item.until,
        dismissible: item.level === "info",
      });
    });
    if (cacheStatus?.overThreshold) {
      list.push({
        id: "cache-over-threshold",
        level: "warning",
        message: `The mod download cache is ${formatBytes(cacheStatus.totalBytes)}, and ${formatBytes(cacheStatus.reclaimableBytes)} of it is not used by any installed mod.`,
        dismissible: true,
        action:
          cacheStatus.reclaimableCount > 0
            ? { label: "Clean cache", onClick: () => void handleCleanCache() }
            : undefined,
      });
    }
    if (
      launcherUpdate?.state === "available" &&
      (launcherUpdate.required ||
        ((settings.skippedUpdateVersion ?? null) !== launcherUpdate.version &&
          (!launcherUpdate.downloaded ||
            dismissedUpdatePromptVersion === launcherUpdate.version)))
    ) {
      list.push({
        id: `launcher-update-${launcherUpdate.version}`,
        level: launcherUpdate.required ? "critical" : "info",
        message: launcherUpdate.downloaded
          ? `Redline ${launcherUpdate.version} is ready. Restart to install it.`
          : updateByHand
            ? PACKAGED_UPDATE_TEXT
            : `Redline ${launcherUpdate.version} is available.`,
        dismissible: !launcherUpdate.required,
        action: launcherUpdate.downloaded
          ? { label: "Restart and install", onClick: handleRestartToUpdate }
          : undefined,
      });
    }
    if (linkNotice) {
      list.push({ id: linkNotice.id, level: "warning", message: linkNotice.message, dismissible: true });
    }
    if (slotSwitchNotice) {
      list.push({
        id: slotSwitchNotice.id,
        level: "info",
        message: slotSwitchNotice.message,
        dismissible: true,
      });
    }
    if (extrasNotice) {
      list.push({
        id: `${EXTRAS_NOTICE}${extrasNotice.key}`,
        level: "info",
        message: extrasNotice.partOnly
          ? `${extrasNotice.listing.title} can do more now that you have OpenRH.`
          : `${extrasNotice.listing.title} runs better with OpenRH.`,
        dismissible: true,
        action: {
          label: extrasNotice.partOnly ? "Add its features" : "Add OpenRH",
          onClick: handleAddExtras,
        },
      });
    }
    return activeNotices(list, dismissedNoticeIds);
  }, [
    loadedCatalogue,
    extrasNotice,
    handleAddExtras,
    cacheStatus,
    launcherUpdate,
    settings.skippedUpdateVersion,
    dismissedUpdatePromptVersion,
    updateByHand,
    linkNotice,
    switchNotice,
    openListingId,
    slotSwitchNotice,
    dismissedNoticeIds,
    handleCleanCache,
    handleRestartToUpdate,
  ]);

  // Privacy-friendly mod view ping: fires once per navigation to a real catalogue listing's page.
  const viewedCatalogueListingId = useMemo(() => {
    if (!openListingId || !loadedCatalogue) return null;
    const localModId = parseLocalOpenId(openListingId);
    if (
      localModId !== null &&
      installedItems.some((item) => item.id === localModId && item.listingId === null)
    ) {
      return null;
    }
    const resolved = localModId ?? openListingId;
    return loadedCatalogue.listings.some((item) => item.id === resolved) ? resolved : null;
  }, [openListingId, loadedCatalogue, installedItems]);

  useEffect(() => {
    if (!viewedCatalogueListingId) {
      lastPingedModIdRef.current = null;
      return;
    }
    if (networkOffline) return;
    if (lastPingedModIdRef.current === viewedCatalogueListingId) return;
    lastPingedModIdRef.current = viewedCatalogueListingId;
    void bridge.metrics.pingModView(viewedCatalogueListingId).catch(() => {});
  }, [viewedCatalogueListingId, networkOffline]);

  if (!snapshot) {
    return <SetupFrame />;
  }

  if (needsFirstRun(snapshot)) {
    return (
      <FirstRunFlow
        key={`first-run-${snapshot.termsAcceptedVersion}-${snapshot.game.status}`}
        snapshot={snapshot}
        mode="first-run"
        listings={allListings}
        initialTheme={activeTheme}
        onAcceptTerms={(crashReports) => bridge.setup.acceptTerms(crashReports)}
        onPickFolder={() => bridge.setup.pickGameFolder()}
        onConfirmFolder={(manualBuild) => bridge.setup.confirmGameFolder(manualBuild)}
        onSetTheme={async (theme) => {
          document.documentElement.dataset.theme = theme;
          setSettings((prev) => ({ ...prev, theme }));
          return bridge.setup.setTheme(theme);
        }}
        onSetIntent={(intent) => bridge.setup.setIntent(intent)}
        linux={LINUX_FIRST_RUN}
        onComplete={(updated, openModId) => {
          setSnapshot(updated);
          if (updated.theme === "dark" || updated.theme === "light") {
            document.documentElement.dataset.theme = updated.theme;
            setSettings((prev) => ({ ...prev, theme: updated.theme }));
          }
          setChangingFolder(false);
          setOpenNewsId(null);
          if (openModId) {
            setActivePage("browse");
            setOpenListingId(openModId);
          } else {
            setOpenListingId(null);
            setActivePage("home");
          }
          void refreshMods();
        }}
      />
    );
  }

  if (changingFolder) {
    return (
      <FirstRunFlow
        key="change-folder"
        snapshot={snapshot}
        mode="change-folder"
        onAcceptTerms={(crashReports) => bridge.setup.acceptTerms(crashReports)}
        onPickFolder={() => bridge.setup.pickGameFolder()}
        onConfirmFolder={(manualBuild) => bridge.setup.confirmGameFolder(manualBuild)}
        linux={LINUX_FIRST_RUN}
        onComplete={(updated) => {
          setSnapshot(updated);
          setChangingFolder(false);
          void refreshMods();
        }}
        onCancelChange={() => setChangingFolder(false)}
      />
    );
  }

  // `needsFirstRun` guarantees `snapshot.game.status === "ready"` here.
  if (snapshot.game.status !== "ready") {
    return <SetupFrame />;
  }
  const readyGame = snapshot.game;
  const keptGame = selectedKept(gameVersions.snapshot);

  // A page for a mod Redline does not know is asked for as `local:<id>`: the id inside a file
  // may be any listing's id, so it must not open that listing's page. Once the file's hash is
  // known and matches a listing, the same name simply means the listing.
  const localModId = openListingId ? parseLocalOpenId(openListingId) : null;
  const unknownOpenMod =
    localModId !== null
      ? (installedItems.find((item) => item.id === localModId && item.listingId === null) ?? null)
      : null;
  const resolvedOpenId = localModId ?? openListingId;
  const matchedCatalogueListing =
    resolvedOpenId && !unknownOpenMod && loadedCatalogue
      ? (loadedCatalogue.listings.find((item) => item.id === resolvedOpenId) ?? null)
      : null;
  const matchedLocalMod =
    unknownOpenMod ??
    (resolvedOpenId && !matchedCatalogueListing
      ? (installedById.get(resolvedOpenId) ?? null)
      : null);
  const openListing =
    matchedCatalogueListing ??
    (matchedLocalMod
      ? createLocalListingFallback(matchedLocalMod, {
          catalogueUnavailable: !loadedCatalogue,
        })
      : null);
  const openListingIsLocalOnly = matchedCatalogueListing === null && matchedLocalMod !== null;

  const openReportListing = openReport?.modId
    ? (loadedCatalogue?.listings.find((listing) => listing.id === openReport.modId) ?? null)
    : null;

  const openNewsPost =
    openNewsId && loadedCatalogue
      ? (loadedCatalogue.news.find((post) => post.id === openNewsId) ?? null)
      : null;

  const openInstalledState = (() => {
    if (!openListing) return null;
    if (openListing.kind === "pack") {
      const packState = resolvePackInstalledState(
        openListing,
        allListings,
        installedById,
        readyGameBuild,
        installingMap,
        installedPacks,
      );
      if (!packState.installed) return null;
      return {
        version: packState.version,
        on: packState.enabled,
        anyOn: packState.anyEnabled,
        scanned: packState.scanned,
        updateWaiting: packState.updateWaiting,
        gameRunning: Boolean(modsSnapshot?.gameRunning),
        marked: packState.marked,
        markedLatestVersion: null,
      };
    }

    const diskMod = openListingIsLocalOnly ? matchedLocalMod : installedById.get(openListing.id);
    if (!diskMod) return null;

    const availability = openListingIsLocalOnly
      ? null
      : resolveListingAvailability(openListing, readyGameBuild, allListings);
    const entry = openListingIsLocalOnly
      ? undefined
      : installedEntries.find((item) => item.id === openListing.id);
    const updateStatus = openListingIsLocalOnly
      ? { updateWaiting: false, recommendedVersion: null }
      : resolveInstalledUpdate(
          diskMod,
          openListing,
          readyGameBuild,
          allListings,
          availability ?? undefined,
        );
    const markedLatestVersion =
      !updateStatus.updateWaiting &&
      availability?.latestIsMarked &&
      availability.latestVersion &&
      availability.latestVersion.version !== diskMod.version
        ? availability.latestVersion.version
        : null;

    return {
      version: diskMod.version,
      on: diskMod.enabled,
      scanned: diskMod.scanned,
      updateWaiting:
        updateStatus.updateWaiting ||
        (!openListingIsLocalOnly &&
          waitingHiddenParts(openListing, allListings, installedById, readyGameBuild).length > 0),
      gameRunning: Boolean(modsSnapshot?.gameRunning),
      pulledUnsafe: !openListingIsLocalOnly && installedById.get(openListing.id)?.pulled === "unsafe",
      marked:
        entry?.marked ??
        (readyGameBuild !== null &&
          openListing.versions.some(
            (v) => v.version === diskMod.version && isBrokenOn(v, readyGameBuild),
          )),
      markedLatestVersion,
    };
  })();

  const openRecommendedUpdateVersion = (() => {
    if (!openListing || openListingIsLocalOnly) return null;
    if (openListing.kind === "pack") return "pack-update";
    const diskMod = installedById.get(openListing.id);
    if (!diskMod) return null;
    const own = resolveInstalledUpdate(diskMod, openListing, readyGameBuild, allListings);
    if (own.updateWaiting) return own.recommendedVersion;
    const [part] = waitingHiddenParts(openListing, allListings, installedById, readyGameBuild);
    return part?.version ?? own.recommendedVersion;
  })();

  // OpenRH is an overlay like any other: its own listing, versions and updates.
  const openRhListing = allListings.find((item) => item.id === OPENRH_LISTING_ID) ?? null;
  const openRhOverlay =
    modsSnapshot?.overlays.find((item) => item.id === OPENRH_LISTING_ID) ?? null;
  const openRhUpdate = (() => {
    if (!openRhListing || !openRhOverlay?.enabled) return null;
    const update = resolveInstalledUpdate(
      openRhOverlay,
      openRhListing,
      readyGameBuild,
      allListings,
    );
    return update.updateWaiting ? update.recommendedVersion : null;
  })();

  const extrasItems = extrasPrompt
    ? chainExtraItems(extrasPrompt.chain, allListings, modsSnapshot)
    : [];
  const requiredUpdate =
    launcherUpdate?.state === "available" && launcherUpdate.required ? launcherUpdate : null;

  // Play on a copied or non-Steam game is dimmed until the exe-start test (F7).
  const playReady = readyGame.source === "steam" || keptGame !== null;

  // Pre-blurred dimmed backdrop for Mod pages and News posts (matching Mod pages).
  const modBackdrop =
    !supportOpen && !openReport && !reportFormOpen
      ? openNewsPost
        ? resolvePictureUrl(openNewsPost.picture ?? undefined) || null
        : openListing
          ? resolvePictureUrl(openListing.screenshots[0]) || null
          : null
      : null;

  async function handleRecheck() {
    setRechecking(true);
    try {
      const updated = await bridge.setup.recheckGame();
      setSnapshot(updated);
      await Promise.all([refreshMods(), gameVersions.refresh()]);
    } finally {
      setRechecking(false);
    }
  }

  async function handleResetFirstRun() {
    if (!bridge.setup.resetFirstRun) return;
    const updated = await bridge.setup.resetFirstRun();
    setSettingsOpen(false);
    setChangingFolder(false);
    setOpenListingId(null);
    setOpenNewsId(null);
    setActivePage("home");
    setSnapshot(updated);
  }

  function handlePlay() {
    if (!playReady) return;
    setStopGameFailed(false);
    void bridge.mods
      .launchGame()
      .then(() => {
        countUse(keptGame === null ? "play" : "play_kept");
        if (settingsRef.current.minimizeOnPlay) void bridge.window.minimize();
        setLaunchPolling(true);
        window.setTimeout(() => setLaunchPolling(false), POST_LAUNCH_POLL_MS);
        window.setTimeout(() => void refreshMods(), 2000);
      })
      .catch((error) => {
        setPlayError(typeof error === "string" ? error : "The game could not be started.");
        void gameVersions.refresh();
      });
  }

  function handleStopGame() {
    if (stoppingGame) return;
    setStoppingGame(true);
    setStopGameFailed(false);
    void bridge.mods
      .closeGame()
      .then((result) => {
        if (result.outcome === "stillRunning") {
          setStopGameFailed(true);
        }
        return refreshMods();
      })
      .catch(() => {
        setStopGameFailed(true);
      })
      .finally(() => {
        setStoppingGame(false);
      });
  }

  const pushedContent =
    supportOpen ? (
      <SupportFormPage
        queuedRequests={queuedSupport}
        flushingOutbox={flushingOutbox}
        onBack={handleCloseSupport}
        onDirtyChange={setSupportFormDirty}
        onSubmit={handleSubmitSupport}
        onFlushOutbox={handleFlushOutbox}
        onCancelQueued={handleCancelQueuedSubmission}
        onSendQueued={handleSendQueuedSupport}
        humanCheckStandIn={humanCheckStandIn}
      />
    ) : openReport ? (
      <ReportDetailPage
        report={openReport}
        modTitle={resolveReportSubjectTitle(openReport, allListings)}
        alreadyMeToo={myReportsSnapshot.meTooIds.includes(openReport.id)}
        alreadyFlagged={myReportsSnapshot.flaggedIds.includes(openReport.id)}
        onBack={handleCloseReportDetail}
        onMeToo={handleMeTooReport}
        onFlag={handleFlagReport}
        onLoadAttachmentPreview={handleLoadReportAttachmentPreview}
        onLoadAttachmentPoster={handleLoadReportAttachmentPoster}
        onLoadClip={handleLoadReportClip}
        onSaveAttachment={handleSaveReportAttachment}
        onEditReport={accountId ? handleEditReport : undefined}
        onDeleteReport={accountId ? handleDeleteReport : undefined}
        creatorTools={
          openReportListing && creatorTools.access.owns(openReportListing) ? (
            <ReportTools
              key={openReport.id}
              reportId={openReport.id}
              versions={sortVersionsNewestFirst(openReportListing.versions).map((item) => item.version)}
              access={creatorTools.access}
              onChanged={handleCreatorReportChanged}
            />
          ) : account.account?.roles.admin ? (
            <AdminReportTools
              key={openReport.id}
              reportId={openReport.id}
              aboutMod={openReport.subject === "mod"}
              versions={
                openReportListing
                  ? sortVersionsNewestFirst(openReportListing.versions).map((item) => item.version)
                  : openReport.subject !== "mod" && launcherVersion
                    ? [launcherVersion]
                    : []
              }
              onChanged={handleCreatorReportChanged}
            />
          ) : undefined
        }
      />
    ) : reportFormOpen ? (
      <ReportFormPage
        key={reportFormKey}
        signedInAccount={account.account}
        listings={allListings}
        installedMods={reportableItems}
        gameBuild={readyGameBuild}
        launcherVersion={launcherVersion}
        initialModId={reportFormInitialModId}
        initialSubject={reportFormInitialSubject}
        initialKind={reportFormInitialKind}
        onBack={handleCloseReportForm}
        onDirtyChange={setReportFormDirty}
        onFindSimilar={handleFindSimilarReports}
        onOpenSimilarReport={handleOpenSimilarReport}
        onPickAttachments={handlePickReportAttachments}
        onRemoveDraftAttachment={handleRemoveDraftAttachment}
        onClearDraftAttachments={handleClearDraftAttachments}
        onPrepareRecentLog={handlePrepareRecentLog}
        onPrepareLauncherLog={handlePrepareLauncherLog}
        onSubmit={handleSubmitBugReport}
        humanCheckStandIn={humanCheckStandIn}
        onDone={handleReportFormDone}
      />
    ) : openNewsPost ? (
      <NewsPage post={openNewsPost} onBack={() => setOpenNewsId(null)} />
    ) : openListing ? (
      <ModPage
        listing={openListing}
        allListings={allListings}
        gameBuild={readyGameBuild}
        favourite={favourites.has(openListing.id)}
        downloadCounts={
          openListingIsLocalOnly
            ? undefined
            : resolveDownloadNumbers(openListing, allListings, downloadCounts)
        }
        reportCount={openListingIsLocalOnly ? undefined : (reportCounts[openListing.id] ?? 0)}
        onOpenReports={
          openListingIsLocalOnly
            ? undefined
            : () =>
                leaveGuard(() => {
                  setOpenListingId(null);
                  setOpenNewsId(null);
                  setMyReportsOnly(false);
                  setReportScope("mod");
                  setReportSelectedModId(openListing.id);
                  setActivePage("reports");
                })
        }
        onReportBug={
          openListingIsLocalOnly ? undefined : () => handleOpenNewReport(openListing.id)
        }
        onOpenSourceCode={
          openListing.sourceUrl && !openListingIsLocalOnly
            ? () => void bridge.mods.openSourceUrl(openListing.id).catch(() => {})
            : undefined
        }
        localOnly={openListingIsLocalOnly}
        localAuthor={
          openListingIsLocalOnly && matchedLocalMod && openListing.kind === "mod"
            ? matchedLocalMod.author
            : ""
        }
        descriptionFromModFile={
          openListingIsLocalOnly &&
          matchedLocalMod !== null &&
          usesModFileDescription(matchedLocalMod)
        }
        installed={openInstalledState}
        installedById={installedById}
        installing={installingMap[openListing.id] ?? null}
        pausedDownload={pausedDownloads[openListing.id] ?? null}
        installError={installErrors[openListing.id] ?? switchErrors[openListing.id] ?? null}
        defenderFolders={blockedFolders}
        onAddOpenRhPart={
          missingOpenRhPart
            ? () =>
                queueOrStartTarget(
                  {
                    kind: "chain",
                    chain: buildExtrasChain(missingOpenRhPart.listing, missingOpenRhPart.extras),
                  },
                  false,
                )
            : undefined
        }
        defenderNotice={
          defenderNotices[openListing.id]
            ? defenderNoticeText(defenderNotices[openListing.id], isLinux)
            : null
        }
        queuedReason={queuedDownloads[openListing.id]?.reason ?? null}
        onCancelQueued={() => handleCancelQueued(openListing.id)}
        onPauseInstall={() => handlePauseInstall(openListing.id)}
        onResumeInstall={() =>
          handleResumeInstall(
            openListing.id,
            pausedDownloads[openListing.id]?.version ?? null,
          )
        }
        onCancelInstall={() => handleCancelInstall(openListing.id)}
        onBack={() => leaveGuard(() => setOpenListingId(null))}
        onToggleFavourite={(next) => handleToggleFavourite(openListing.id, next)}
        onOpenListing={(listingId) =>
          leaveGuard(() => {
            setOpenNewsId(null);
            setOpenListingId(listingId);
          })
        }
        onInstall={
          openListingIsLocalOnly
            ? undefined
            : (version) => handleRequestInstall(openListing.id, version)
        }
        onInstallPack={
          openListingIsLocalOnly
            ? undefined
            : (selectedPartIds) => handleRequestInstallPack(openListing.id, selectedPartIds)
        }
        onRetryInstall={
          openListingIsLocalOnly || !installErrors[openListing.id]
            ? undefined
            : () => {
                const previous = lastInstallAttempt[openListing.id];
                if (previous?.target.kind === "chain") {
                  startChain(previous.target.chain);
                } else if (previous?.target.kind === "pack") {
                  void executeInstallPack(
                    previous.target.packId,
                    previous.target.partIds,
                    defenderPref.enabled,
                  );
                } else {
                  void executeInstall(
                    openListing.id,
                    previous?.target.kind === "mod" ? previous.target.version : null,
                    defenderPref.enabled,
                  );
                }
              }
        }
        onDismissNotice={() => {
          setDefenderNotices((prev) => {
            if (!(openListing.id in prev)) return prev;
            const next = { ...prev };
            delete next[openListing.id];
            return next;
          });
        }}
        onToggle={(next) => handleToggleMod(openListing.id, next)}
        onEnableAllPack={() => handleSetPackEnabled(openListing.id, true)}
        onDisableAllPack={() => handleSetPackEnabled(openListing.id, false)}
        onUpdate={
          openInstalledState?.updateWaiting && openRecommendedUpdateVersion
            ? () => handleUpdateModOrPack(openListing.id, openRecommendedUpdateVersion)
            : undefined
        }
        onRemove={() => handleRequestRemove(openListing, openListingIsLocalOnly)}
        onOpenFolder={() => handleOpenFolder(openListing.id)}
        windowsOnly={isLinux}
        neededRedline={
          needsNewerRedline(openListing, launcherVersion) ? openListing.needsRedline : undefined
        }
        onUpdateRedline={() => setSettingsOpen(true)}
        onCheckFiles={
          openListing.kind === "overlay" ? () => void handleCheckFiles(openListing) : undefined
        }
        onOpenTool={
          openListing.kind === "tool"
            ? () => void bridge.mods.openTool(openListing.id).catch(() => {})
            : undefined
        }
        onOpenVideo={
          openListing.video && !openListingIsLocalOnly
            ? () => void bridge.video.open(openListing.id).catch(() => {})
            : undefined
        }
        videoInApp={settings.videoInApp}
        loadVideoEmbedId={() => bridge.video.embedId(openListing.id)}
        autoUpdateMode={
          openListingIsLocalOnly || !hasAutoUpdateMenu(openListing.kind)
            ? undefined
            : resolveAutoUpdateMode(updatePrefs, openListing.id)
        }
        onChangeAutoUpdateMode={
          openListingIsLocalOnly || !hasAutoUpdateMenu(openListing.kind)
            ? undefined
            : (mode) => handleChangeModAutoUpdateMode(openListing.id, mode)
        }
        {...creatorPageParts(creatorTools, openListing, openListingIsLocalOnly)}
      />
    ) : undefined;

  return (
    <>
      <Frame
        pages={pages}
        active={activePage}
        onNavigate={(pageId) => leaveGuard(() => handleNavigate(pageId))}
        onCloseWindow={() => leaveGuard(() => void bridge.window.close())}
        onSettings={() => {
          countUse("settings");
          setSettingsAtVersions(false);
          setSettingsOpen(true);
          void gameVersions.refresh();
          void refreshCache();
        }}
        onAccount={account.openSheet}
        account={
          account.account
            ? { displayName: account.account.displayName, signedIn: true }
            : null
        }
        notices={frameNotices}
        onDismissNotice={handleDismissNotice}
        offline={isOfflineIndicator}
        offlineText={offlineHoverText}
        play={{
          ready: playReady,
          running: Boolean(modsSnapshot?.gameRunning),
          stopping: stoppingGame,
          stopFailed: stopGameFailed,
          warning: playWarning,
          onPlay: handlePlay,
          onStop: handleStopGame,
        }}
        playMenu={
          modsSnapshot?.gameRunning ? null : (
            <VersionPicker
              versions={gameVersions.snapshot}
              onSelect={(target) => void gameVersions.select(target)}
              onManage={() => {
                setSettingsAtVersions(true);
                setSettingsOpen(true);
                void refreshCache();
              }}
            />
          )
        }
        glass={settings.glassEnabled}
        backdrop={modBackdrop}
        pushed={pushedContent}
      >
        {activePage === "home" ? (
          <HomePage
            catalogueStatus={catalogueStatus}
            installedEntries={installedEntries}
            installedById={installedById}
            installedPacks={installedPacks}
            installing={installingMap}
            gameBuild={readyGameBuild}
            gameRunning={Boolean(modsSnapshot?.gameRunning)}
            favourites={favourites}
            downloadCounts={downloadCounts}
            offlineNotice={offlineBannerText}
            onRefreshCatalogue={() => void handleRefreshCatalogue()}
            refreshingCatalogue={refreshingCatalogue}
            onOpenListing={(listingId) => {
              setOpenNewsId(null);
              setOpenListingId(listingId);
            }}
            onOpenNews={(newsId) => {
              setOpenListingId(null);
              setOpenNewsId(newsId);
            }}
            onBrowse={() => handleNavigate("browse")}
            onToggleMod={handleToggleMod}
            onUpdateMod={handleUpdateModOrPack}
            onToggleFavourite={handleToggleFavourite}
            onRetryCatalogue={handleRetryCatalogue}
          />
        ) : activePage === "my-mods" ? (
          <MyModsPage
            snapshot={myModsSnapshot}
            listings={allListings}
            gameBuild={readyGameBuild}
            favourites={favourites}
            installing={installingMap}
            pausedDownloads={pausedDownloads}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            onToggleMod={handleToggleMod}
            onTogglePack={handleSetPackEnabled}
            onUpdateMod={handleUpdateModOrPack}
            onResumeInstall={handleResumeInstall}
            onCancelInstall={handleCancelInstall}
            onToggleFavourite={handleToggleFavourite}
            onOpenMod={(modId) => {
              setOpenNewsId(null);
              setOpenListingId(modId);
            }}
            onOpenModsFolder={handleOpenModsFolder}
            onReportBug={() => handleOpenNewReport()}
            onRefresh={() => void handleManualRefreshMods()}
            refreshing={refreshingMods}
            onBrowse={() => handleNavigate("browse")}
            findings={gameFolderFindings}
            linkingId={linkingOverlayId}
            linkMessage={linkMessage}
            onLinkDetected={handleLinkDetectedOverlay}
            launchOptions={
              linux &&
              showLaunchOptionsNotice(
                isLinux,
                linux.launchOptions,
                modsSnapshot?.overlays.length ?? 0,
              )
                ? linux.launchOptions
                : null
            }
          />
        ) : activePage === "reports" ? (
          <ReportsBoardPage
            listings={allListings}
            installedModIds={installedModIds}
            reports={boardReports}
            queuedReports={myReportsSnapshot.queued}
            loading={boardLoading}
            offline={boardOffline || networkOffline}
            scope={reportScope}
            selectedModId={reportSelectedModId}
            myReportsOnly={myReportsOnly}
            showGameBugs={showGameBugs}
            expandedStacks={expandedReportStacks}
            onToggleStack={handleToggleReportStack}
            onScopeChange={setReportScope}
            onSelectedModIdChange={setReportSelectedModId}
            onMyReportsOnlyChange={setMyReportsOnly}
            onShowGameBugsChange={setShowGameBugs}
            onRefresh={() => {
              if (hasQueuedSubmissions && !networkOffline) {
                void handleFlushOutbox();
              } else {
                void loadReportsBoard();
              }
            }}
            onNewReport={handleOpenNewReport}
            onOpenReport={(report) => setOpenReport(report)}
            onOpenSupport={handleOpenSupport}
            onFlushOutbox={() => void handleFlushOutbox()}
            onCancelQueued={(queueId) => void handleCancelQueuedSubmission(queueId)}
            onSendQueued={handleSendQueuedReport}
            humanCheckStandIn={humanCheckStandIn}
            flushingOutbox={flushingOutbox}
            flashNotice={reportsFlashNotice}
            onDismissFlashNotice={() => setReportsFlashNotice(null)}
          />
        ) : activePage === "openrh" ? (
          <OpenRhPage
            bridge={bridge.openrh}
            gameRunning={Boolean(modsSnapshot?.gameRunning)}
            playTarget={gameVersions.snapshot.playTarget}
            offer={openRhOffer(openRhListing !== null, openRhOverlay?.enabled ?? null)}
            updateVersion={openRhUpdate}
            onOpenListing={
              openRhListing
                ? () => {
                    setOpenNewsId(null);
                    setOpenListingId(OPENRH_LISTING_ID);
                  }
                : null
            }
            onAskForFeature={
              openRhListing
                ? () => handleOpenNewReport(OPENRH_LISTING_ID, "mod", "suggestion")
                : null
            }
            onUpdate={() => {
              if (openRhUpdate) handleUpdateModOrPack(OPENRH_LISTING_ID, openRhUpdate);
            }}
            onSwitchOnOverlay={() => handleToggleMod(OPENRH_LISTING_ID, true)}
            onGameStarted={() => void refreshMods()}
          />
        ) : (
          <BrowsePage
            catalogueStatus={catalogueStatus}
            gameBuild={readyGameBuild}
            favourites={favourites}
            downloadCounts={downloadCounts}
            installedById={installedById}
            installedPacks={installedPacks}
            installing={installingMap}
            pausedDownloads={pausedDownloads}
            gameRunning={Boolean(modsSnapshot?.gameRunning)}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            offlineNotice={offlineBannerText}
            onRefreshCatalogue={() => void handleRefreshCatalogue()}
            refreshingCatalogue={refreshingCatalogue}
            onToggleFavourite={handleToggleFavourite}
            onToggleMod={handleToggleMod}
            onUpdateMod={handleUpdateModOrPack}
            onResumeInstall={handleResumeInstall}
            onOpenListing={(listingId) => {
              setOpenNewsId(null);
              setOpenListingId(listingId);
            }}
            onRetryCatalogue={handleRetryCatalogue}
          />
        )}
      </Frame>

      <SettingsSheet
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        snapshot={snapshot}
        game={readyGame}
        rechecking={rechecking}
        onChangeFolder={() => {
          setSettingsOpen(false);
          setChangingFolder(true);
        }}
        onRecheck={() => void handleRecheck()}
        onResetFirstRun={bridge.setup.resetFirstRun ? () => void handleResetFirstRun() : undefined}
        settings={settings}
        onChangeSettings={handleChangeSettings}
        defenderPref={defenderPref}
        onChangeDefender={handleChangeDefender}
        onScanFile={() => bridge.mods.scanFile()}
        listings={allListings}
        updatePrefs={updatePrefs}
        onChangeUpdatePrefs={persistUpdatePrefs}
        onRequestEnableAutoUpdate={() => setConfirmAutoUpdateOpen(true)}
        launcherVersion={launcherVersion}
        update={launcherUpdate}
        checkingUpdate={checkingUpdate}
        updateProgress={updateProgress}
        onCheckUpdate={() => void checkLauncherUpdate()}
        onDownloadUpdate={() => launcherUpdate && void downloadLauncherUpdate(launcherUpdate)}
        onRestartToUpdate={handleRestartToUpdate}
        cache={cacheStatus}
        gameRunning={Boolean(modsSnapshot?.gameRunning)}
        cleaningCache={cleaningCache}
        cacheMessage={cacheMessage}
        onCleanCache={() => void handleCleanCache()}
        onContactSupport={handleOpenSupport}
        versions={gameVersions}
        showVersions={settingsAtVersions}
        updateByHand={updateByHand}
        linux={
          isLinux
            ? {
                load: LINUX_WHERE_THINGS_ARE,
                onPickPrefix: () => bridge.linux.pickWinePrefix(),
                onOpenGameFolder: () => void bridge.mods.openOverlayFolder().catch(() => {}),
                onOpenModsFolder: handleOpenModsFolder,
              }
            : undefined
        }
      />

      <AccountSheet
        open={account.sheetOpen}
        onClose={account.closeSheet}
        account={account.account}
        authBusy={account.authBusy}
        waitingForBrowser={account.waitingForBrowser}
        authError={account.authError}
        authSuccessMessage={account.authSuccessMessage}
        onStartDiscordLogin={account.startLogin}
        onCancelLogin={account.cancelLogin}
        onCompleteLogin={account.completeLogin}
        onLogout={async () => leaveGuard(() => void account.logout())}
        yourMods={
          creatorTools.access.status ? (
            <YourMods
              access={creatorTools.access}
              listedIds={listedModIds}
              onOpenMod={(modId) => {
                account.closeSheet();
                leaveGuard(() => {
                  handleNavigate("browse");
                  setOpenListingId(modId);
                });
              }}
            />
          ) : undefined
        }
        syncData={account.syncData}
        syncing={account.syncing}
        syncMessage={account.syncMessage}
        localFavouritesCount={favouritesList.length}
        enabledCatalogueModIds={enabledCatalogueModIds}
        listings={allListings}
        onSyncNow={account.syncNow}
        onRestoreFromCloud={account.restoreFromCloud}
        onSaveLoadout={(name) => account.saveLoadout(name, enabledCatalogueModIds)}
        onApplyLoadout={handleApplyLoadout}
        onDeleteLoadout={account.deleteLoadout}
        supportTickets={account.supportTickets}
        supportLoading={account.supportLoading}
        supportError={account.supportError}
        onRefreshSupport={account.refreshSupport}
        onLoadSupportThread={account.loadSupportThread}
        onReplySupport={account.replySupport}
        onNewSupportRequest={() => {
          account.closeSheet();
          handleOpenSupport();
        }}
        playerReports={account.playerReports}
        reportsLoading={account.reportsLoading}
        reportsError={account.reportsError}
        onRefreshReports={account.refreshReports}
        onOpenReport={(report) => {
          account.closeSheet();
          setSupportOpen(false);
          setOpenReport(playerReportToBugReport(report));
        }}
        onWithdrawReport={async (reportId) => {
          try {
            await handleDeleteReport(reportId);
          } catch (error) {
            account.setReportsError(
              typeof error === "string" ? error : "Could not withdraw that report.",
            );
          }
        }}
      />

      <CreatorDialogs tools={creatorTools} />

      <AccountPromoDialog
        open={account.showPrompt}
        busy={account.authBusy}
        onDismiss={account.dismissPrompt}
        onSignIn={() => {
          account.dismissPrompt();
          account.openSheet();
          void account.startLogin();
        }}
      />

      {/* Dependencies: what an install or switch-on needs, or what a switch-off or removal affects. */}
      <Confirm
        title={listPrompt?.title ?? "Needed by other mods"}
        open={listPrompt !== null}
        confirmLabel={listPrompt?.confirmLabel ?? "Proceed"}
        cancelLabel="Cancel"
        onConfirm={() => {
          const action = listPrompt?.onProceed;
          setListPrompt(null);
          action?.();
        }}
        onCancel={() => setListPrompt(null)}
        secondaryAction={
          listPrompt?.other
            ? {
                label: listPrompt.other.label,
                onClick: () => {
                  const action = listPrompt.other?.onProceed;
                  setListPrompt(null);
                  action?.();
                },
              }
            : undefined
        }
        extra={
          listPrompt && listPrompt.items.length > 0 ? (
            <ul className="flex flex-col gap-1 rounded-lg border border-line bg-raised p-3 text-body text-text">
              {listPrompt.items.map((item) => (
                <li key={item}>{item}</li>
              ))}
            </ul>
          ) : undefined
        }
      >
        {listPrompt?.intro}
      </Confirm>

      {/* Defender heads-up for fresh tools and overlays (F14). */}
      <Confirm
        title={
          extrasItems.length === 1 ? `Install ${extrasItems[0].title}?` : "Install these add-ons?"
        }
        open={extrasPrompt !== null}
        confirmLabel={isLinux ? "Install" : "Scan & install"}
        cancelLabel="Cancel"
        secondaryAction={
          isLinux
            ? undefined
            : {
                label: "Install without scan",
                onClick: handleExtrasWithoutScan,
              }
        }
        onConfirm={handleExtrasScan}
        onCancel={() => setExtrasPrompt(null)}
        extra={
          <>
            <p className="text-small text-second">
              {isLinux
                ? "No virus scanner is built in on Linux, so this download isn't scanned."
                : "Scan & install checks the download with Windows Defender first and stops if it finds a known threat. Install without scan installs right away without scanning."}
            </p>
            {!isLinux && extrasExceptionFolders.length > 0 ? (
              <details className="rounded-xl border border-line bg-raised/60 px-3.5 py-2.5 text-small text-second">
                <summary className="cursor-pointer select-none font-medium text-text">
                  How to add a Windows Defender exception yourself
                </summary>
                <div className="mt-2.5">
                  <ExceptionByHand folders={extrasExceptionFolders} />
                </div>
              </details>
            ) : null}
          </>
        }
      >
        {extrasItems.map((item) => `${item.title} by ${item.creator}`).join(", ")} may hook into
        the game or other programs (injection), and antivirus programs sometimes flag that by
        mistake. You download and use {extrasItems.length === 1 ? "it" : "them"} at your own risk.
      </Confirm>

      {/* Not enough free disk space for a download (F10). */}
      <Confirm
        title="The game did not start"
        open={playError !== null}
        dismissible={false}
        confirmLabel="Close"
        cancelLabel="Close"
        onConfirm={() => setPlayError(null)}
        onCancel={() => setPlayError(null)}
      >
        {playError}
      </Confirm>

      {/* Defender started but did not finish the check. A detection never comes here. */}
      <Confirm
        title="Install without a scan?"
        open={scanFailedPrompt !== null}
        confirmLabel="Install anyway"
        cancelLabel="Don't install"
        onConfirm={() => {
          const retry = scanFailedPrompt?.retry;
          setScanFailedPrompt(null);
          retry?.();
        }}
        onCancel={() => {
          scanFailedPrompt?.downloadIds.forEach(handleCancelInstall);
          setScanFailedPrompt(null);
        }}
      >
        {scanFailedPrompt
          ? `Windows Defender couldn't check ${titleOf(scanFailedPrompt.listingId)}. It didn't find anything, but it didn't finish either. This can happen when Defender is turned off or another antivirus program is used. The download is complete and matches the mods list.`
          : null}
      </Confirm>

      <Confirm
        title="Not enough free space"
        open={lowSpacePrompt !== null}
        confirmLabel={cleaningCache ? "Cleaning\u2026" : "Clean cache"}
        cancelLabel="Close"
        secondaryAction={
          lowSpacePrompt && lowSpacePrompt.freeBytes >= lowSpacePrompt.requiredBytes / 2
            ? {
                label: "Install anyway",
                onClick: () => {
                  const retry = lowSpacePrompt.retry;
                  setLowSpacePrompt(null);
                  retry();
                },
              }
            : undefined
        }
        confirmDisabled={cleaningCache || !cacheStatus || cacheStatus.reclaimableCount === 0}
        onConfirm={() => {
          setLowSpacePrompt(null);
          void handleCleanCache();
        }}
        onCancel={() => setLowSpacePrompt(null)}
      >
        {lowSpacePrompt
          ? `${allListings.find((item) => item.id === lowSpacePrompt.listingId)?.title ?? lowSpacePrompt.listingId} needs about ${formatBytes(lowSpacePrompt.requiredBytes)} of free space, and only ${formatBytes(lowSpacePrompt.freeBytes)} is free on the drive. Clean the mod download cache, or free some space, then try again.`
          : null}
      </Confirm>

      {/* Discord-style popup when a newer Redline update is available, downloading, or ready. */}
      {launcherUpdate?.state === "available" &&
        !launcherUpdate.required &&
        installingUpdate === null && (
          <UpdatePrompt
            open={
              (settings.skippedUpdateVersion ?? null) !== launcherUpdate.version &&
              dismissedUpdatePromptVersion !== launcherUpdate.version
            }
            version={launcherUpdate.version}
            notes={launcherUpdate.notes}
            downloaded={launcherUpdate.downloaded}
            progress={updateProgress}
            updateByHand={updateByHand}
            onDownload={() => void downloadLauncherUpdate(launcherUpdate)}
            onRestartAndInstall={handleRestartToUpdate}
            onSkip={() => handleSkipLauncherUpdate(launcherUpdate.version)}
            onClose={() => setDismissedUpdatePromptVersion(launcherUpdate.version)}
          />
        )}

      {/* A security update the player cannot skip (F11). */}
      <Confirm
        title="Redline update required"
        open={requiredUpdate !== null && installingUpdate === null}
        dismissible={false}
        confirmLabel={
          requiredUpdate?.downloaded
            ? "Restart and install"
            : updateByHand
              ? "Got it"
              : updateProgress !== null
              ? `Downloading ${updateProgress}%`
              : "Download update"
        }
        confirmDisabled={!requiredUpdate?.downloaded && updateProgress !== null}
        cancelLabel="Later"
        onCancel={() => {}}
        onConfirm={() => {
          if (!requiredUpdate) return;
          if (requiredUpdate.downloaded) handleRestartToUpdate();
          else if (updateByHand) return;
          else if (launcherUpdate) void downloadLauncherUpdate(launcherUpdate);
        }}
      >
        Redline {requiredUpdate?.version} fixes a security problem and has to be installed before
        Redline goes on.
        {updateByHand && !requiredUpdate?.downloaded ? ` ${PACKAGED_UPDATE_TEXT}` : ""}
      </Confirm>

      {/* Full-window Discord-style loading screen while handing off to the silent installer. */}
      <UpdateInstallingScreen
        open={installingUpdate !== null}
        version={installingUpdate?.version ?? ""}
        error={installingUpdate?.error ?? null}
        onDismissError={() => setInstallingUpdate(null)}
      />

      {/* Auto-update opt-in save-pinning warning (FIRST-BUILD-SPEC F6). */}
      <Confirm
        title="Enable auto-update?"
        open={confirmAutoUpdateOpen}
        confirmLabel="Enable"
        cancelLabel="Cancel"
        onConfirm={() => {
          setConfirmAutoUpdateOpen(false);
          persistUpdatePrefs({ ...updatePrefs, autoUpdateEnabled: true });
        }}
        onCancel={() => setConfirmAutoUpdateOpen(false)}
      >
        Saves pin exact mod versions. Updates apply while the game is closed, and creator-marked
        updates are never applied automatically.
      </Confirm>

      {/* Opt-in save-pinning warning before manual updates or Version History rollbacks (F6). */}
      <Confirm
        title="Update mod?"
        open={saveWarningPrompt !== null}
        confirmLabel="Install"
        cancelLabel="Cancel"
        onConfirm={() => {
          if (!saveWarningPrompt) return;
          const target = saveWarningPrompt;
          setSaveWarningPrompt(null);
          startTargetWithDefenderCheck(target);
        }}
        onCancel={() => setSaveWarningPrompt(null)}
      >
        Saves pin exact mod versions. Existing saves may expect the version currently installed.
      </Confirm>

      {/* Shared-part dependency warning before disabling or removing a part another pack needs (§7 #6, F4). */}
      <Confirm
        title={sharedPartPrompt?.title ?? "Affected packs"}
        open={sharedPartPrompt !== null}
        confirmLabel="Proceed"
        cancelLabel="Cancel"
        onConfirm={() => {
          const action = sharedPartPrompt?.onProceed;
          setSharedPartPrompt(null);
          action?.();
        }}
        onCancel={() => setSharedPartPrompt(null)}
      >
        {sharedPartPrompt
          ? `Needed by ${sharedPartPrompt.affectedPackTitles.join(", ")}.`
          : null}
      </Confirm>

      {/* First-download Windows Defender prompt (FIRST-BUILD-SPEC F3, DESIGN-LANGUAGE §7 #5). */}
      <Confirm
        title="Scan downloads?"
        open={defenderPrompt !== null}
        confirmLabel="Install"
        cancelLabel="Cancel"
        onConfirm={handleConfirmDefenderPrompt}
        onCancel={() => setDefenderPrompt(null)}
        extra={
          <TickBox
            checked={defenderTick}
            onChange={setDefenderTick}
            label="Scan downloads with Windows Defender"
          />
        }
      >
        Windows Defender checks for known malware only and is not a promise that a mod is safe.
      </Confirm>

      {/* Game-running action dialog for actions started outside a tile switch (F4, §7). */}
      <Confirm
        title="Close the game?"
        open={gameOpenPrompt !== null}
        confirmLabel={closingGame ? "Closing..." : "Close and apply"}
        confirmDisabled={closingGame}
        cancelLabel="Cancel"
        secondaryAction={{
          label: "Wait until closed",
          onClick: handleWaitUntilClosed,
          disabled: closingGame,
        }}
        onConfirm={() => void handleCloseGameAndApply()}
        onCancel={() => {
          setGameOpenPrompt(null);
          setCloseGameError(null);
        }}
        extra={
          closeGameError ? (
            <p className="text-small text-amber">{closeGameError}</p>
          ) : undefined
        }
      >
        The game is open. Close it to apply this change now, or wait and apply when it closes.
      </Confirm>
    </>
  );
}
