import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Compass, Home, LayoutGrid, LifeBuoy, MessageSquare, SlidersHorizontal } from "lucide-react";
import { bridge } from "@/bridge";
import type {
  BugReport,
  CatalogueStatus,
  DefenderPreference,
  DownloadCountsRecord,
  InstalledModInfo,
  InstalledModsSnapshot,
  InstallProgressEvent,
  MyReportsSnapshot,
  QueuedSupportRequest,
  ReportCountsRecord,
  ReportSubject,
  SetupSnapshot,
  SimilarReportsTarget,
  UpdatePreferences,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { ScanFileRow, SectionTitle } from "@/parts/blocks";
import { Button, Confirm, Sheet, Switch, TickBox } from "@/parts/controls";
import { Frame, mostSevereNotice, SetupFrame } from "@/parts/frame";
import type { PageEntry } from "@/parts/frame";
import type { FrameDemo } from "@/parts/parts-page";
import { NOTICE_SAMPLES } from "@/parts/parts-page/notice-samples";
import {
  BrowsePage,
  formatCatalogueAge,
  formatOfflineHoverText,
  isCatalogueExpiredForDownloads,
  isCatalogueStale,
  resolveListingAvailability,
  resolvePictureUrl,
  type BrowseViewMode,
} from "@/screens/browse";
import { FirstRunFlow } from "@/screens/first-run";
import { GameStatusPage } from "@/screens/game-status";
import { HomePage, NewsPage } from "@/screens/home";
import { ModPage, type ModAutoUpdateMode, type ModQueuedReason } from "@/screens/mod-page";
import {
  buildInstalledModEntries,
  countWaitingUpdates,
  createLocalListingFallback,
  findAffectedInstalledPacks,
  hasEnabledMarkedMod,
  MyModsPage,
  resolveInstalledUpdate,
  resolvePackInstalledState,
} from "@/screens/my-mods";
import {
  ReportDetailPage,
  ReportFormPage,
  ReportsBoardPage,
  resolveReportSubjectTitle,
  type ReportScope,
} from "@/screens/reports";
import { SupportFormPage } from "@/screens/support";

// The parts page shows every part in every state (docs/archive/PLAN-02-THE-PARTS.md, D8).
// It is a developer's page, so a release build carries neither it nor its pictures.
const PartsPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PartsPage })))
  : null;
const PushedPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PushedExample })))
  : null;

const START_DEMO: FrameDemo = {
  notice: "none",
  offline: false,
  playReady: true,
  playRunning: false,
  playWarning: false,
  glass: true,
  pushed: false,
};

const DEFAULT_UPDATE_PREFS: UpdatePreferences = {
  autoUpdateEnabled: false,
  perModOverrides: {},
  saveVersionWarning: false,
};

const EMPTY_MY_REPORTS: MyReportsSnapshot = {
  reports: [],
  queued: [],
  meTooIds: [],
  flaggedIds: [],
  offline: false,
};

const AUTO_UPDATE_CHECK_INTERVAL_MS = 3 * 60 * 60 * 1000;
const POST_LAUNCH_POLL_MS = 24_000;

type QueuedModAction =
  | { type: "install"; modId: string; version: string | null; scanWithDefender: boolean }
  | { type: "installPack"; packId: string; partIds: string[]; scanWithDefender: boolean }
  | { type: "remove"; modId: string }
  | { type: "removeMany"; modIds: string[] }
  | { type: "setManyEnabled"; modIds: string[]; enabled: boolean };

type PendingInstallTarget =
  | { kind: "mod"; modId: string; version: string | null }
  | { kind: "pack"; packId: string; partIds: string[] };

type QueuedOfflineDownload =
  | { kind: "mod"; modId: string; version: string | null; reason: ModQueuedReason }
  | { kind: "pack"; packId: string; partIds: string[]; reason: ModQueuedReason };

interface SharedPartConfirmState {
  title: string;
  affectedPackTitles: string[];
  onProceed: () => void;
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

function shouldAutoUpdateMod(prefs: UpdatePreferences, modId: string): boolean {
  const override = prefs.perModOverrides[modId];
  if (override !== undefined) return override;
  return prefs.autoUpdateEnabled;
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null);
  const [changingFolder, setChangingFolder] = useState(false);
  const [activePage, setActivePage] = useState<string>("home");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [rechecking, setRechecking] = useState(false);
  const [demo, setDemo] = useState<FrameDemo>(START_DEMO);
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
  const [reportFormInitialSubject, setReportFormInitialSubject] =
    useState<ReportSubject>("mod");
  const [launcherVersion, setLauncherVersion] = useState<string>("0.1.0");
  const [reportsRefreshTick, setReportsRefreshTick] = useState(0);
  const [reportsFlashNotice, setReportsFlashNotice] = useState<{
    text: string;
    queued?: boolean;
  } | null>(null);
  const [supportOpen, setSupportOpen] = useState(false);

  const [modsSnapshot, setModsSnapshot] = useState<InstalledModsSnapshot | null>(null);
  const [refreshingMods, setRefreshingMods] = useState(false);
  const [defenderPref, setDefenderPref] = useState<DefenderPreference>({
    prompted: false,
    enabled: true,
  });
  const [updatePrefs, setUpdatePrefs] = useState<UpdatePreferences>(DEFAULT_UPDATE_PREFS);
  const [confirmAutoUpdateOpen, setConfirmAutoUpdateOpen] = useState(false);

  const [installingMap, setInstallingMap] = useState<Record<string, InstallProgressEvent>>({});
  const [installErrors, setInstallErrors] = useState<Record<string, string>>({});
  const [defenderNotices, setDefenderNotices] = useState<Record<string, string>>({});
  const [lastInstallAttempt, setLastInstallAttempt] = useState<
    Record<string, { target: PendingInstallTarget; scanWithDefender: boolean }>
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
  const autoUpdatedAttemptedRef = useRef<Set<string>>(new Set());
  const outboxFlushInFlightRef = useRef(false);
  const startupOutboxFlushedRef = useRef(false);
  const prevNetworkOfflineRef = useRef(networkOffline);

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

        // Background live refresh on startup: updates to the latest verified signed
        // catalogue, download counts, and open report counts without blocking initial render.
        void Promise.all([
          bridge.refreshCatalogue(),
          bridge.downloadCounts().catch(() => null),
          bridge.reports.counts().catch(() => null),
        ]).then(([refreshedCatalogue, refreshedCounts, refreshedReportCounts]) => {
          if (cancelled) return;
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
    if (activePage === "parts") return;
    let cancelled = false;
    let lastCheckedAt = Date.now();

    const silentRefresh = () => {
      if (cancelled || document.hidden) return;
      lastCheckedAt = Date.now();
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
  }, [activePage]);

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

  // Re-read Mods\ and profile.json whenever the window returns to the front (F4, §3.2).
  useEffect(() => {
    function handleWindowFocus() {
      void refreshMods();
    }
    window.addEventListener("focus", handleWindowFocus);
    return () => window.removeEventListener("focus", handleWindowFocus);
  }, [refreshMods]);

  // Subscribe to Rust install progress events.
  useEffect(() => {
    return bridge.mods.onInstallProgress((event) => {
      setInstallingMap((prev) => ({ ...prev, [event.modId]: event }));
    });
  }, []);

  const executeInstall = useCallback(
    async (modId: string, version: string | null, scanWithDefender: boolean) => {
      setLastInstallAttempt((prev) => ({
        ...prev,
        [modId]: { target: { kind: "mod", modId, version }, scanWithDefender },
      }));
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
        const result = await bridge.mods.install(modId, version, scanWithDefender);
        setModsSnapshot(result.snapshot);
        if (result.outcome === "gameRunning") {
          setCloseGameError(null);
          setGameOpenPrompt({ type: "install", modId, version, scanWithDefender });
        } else if (result.outcome === "cancelled") {
          // Player stopped the download; leave the page clean without an error banner.
        } else if (result.outcome === "failed") {
          setInstallErrors((prev) => ({ ...prev, [modId]: result.reason }));
        } else {
          if (result.defenderNotice) {
            const notice = result.defenderNotice;
            setDefenderNotices((prev) => ({ ...prev, [modId]: notice }));
          }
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
    [],
  );

  const executeInstallPack = useCallback(
    async (packId: string, partIds: string[], scanWithDefender: boolean) => {
      setLastInstallAttempt((prev) => ({
        ...prev,
        [packId]: { target: { kind: "pack", packId, partIds }, scanWithDefender },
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
        const result = await bridge.mods.installPack(packId, partIds, scanWithDefender);
        setModsSnapshot(result.snapshot);
        if (result.outcome === "gameRunning") {
          setCloseGameError(null);
          setGameOpenPrompt({ type: "installPack", packId, partIds, scanWithDefender });
        } else if (result.outcome === "cancelled") {
          // Player cancelled pack installation.
        } else if (result.outcome === "failed") {
          setInstallErrors((prev) => ({ ...prev, [packId]: result.reason }));
        } else {
          if (result.defenderNotice) {
            const notice = result.defenderNotice;
            setDefenderNotices((prev) => ({ ...prev, [packId]: notice }));
          }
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
    [],
  );

  const executeRemove = useCallback(async (modId: string, isLocalOnly: boolean) => {
    try {
      const result = await bridge.mods.remove(modId);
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
      if (isLocalOnly && openListingIdRef.current === modId) {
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

  const executeSetManyEnabled = useCallback(
    async (modIds: string[], enabled: boolean) => {
      try {
        const result = await bridge.mods.setManyEnabled(modIds, enabled);
        setModsSnapshot(result.snapshot);
        if (result.outcome === "gameRunning") {
          setCloseGameError(null);
          setGameOpenPrompt({ type: "setManyEnabled", modIds, enabled });
        }
      } catch {
        void refreshMods();
      }
    },
    [refreshMods],
  );

  const loadedCatalogue =
    catalogueStatus && catalogueStatus.state !== "failed" ? catalogueStatus.catalogue : null;

  const allListings = useMemo(() => loadedCatalogue?.listings ?? [], [loadedCatalogue]);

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
          const inCatalogue = allListings.some((item) => item.id === action.modId);
          void executeRemove(action.modId, !inCatalogue);
          break;
        }
        case "removeMany":
          void executeRemoveMany(action.modIds);
          break;
        case "setManyEnabled":
          void executeSetManyEnabled(action.modIds, action.enabled);
          break;
      }
    },
    [
      allListings,
      executeInstall,
      executeInstallPack,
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

  const installedById = useMemo(() => {
    const map = new Map<string, InstalledModInfo>();
    for (const mod of modsSnapshot?.mods ?? []) {
      map.set(mod.id, mod);
    }
    return map;
  }, [modsSnapshot]);

  const readyGameBuild = snapshot?.game.status === "ready" ? snapshot.game.build : null;

  const installedEntries = useMemo(() => {
    if (!modsSnapshot) return [];
    return buildInstalledModEntries({
      mods: modsSnapshot.mods,
      listings: allListings,
      gameBuild: readyGameBuild,
      favourites,
      installing: installingMap,
      duplicateIds: modsSnapshot.duplicateIds,
    });
  }, [modsSnapshot, allListings, readyGameBuild, favourites, installingMap]);

  const waitingUpdateCount = useMemo(
    () => countWaitingUpdates(installedEntries),
    [installedEntries],
  );

  const playWarning = useMemo(
    () => hasEnabledMarkedMod(modsSnapshot?.mods ?? [], allListings, readyGameBuild),
    [modsSnapshot, allListings, readyGameBuild],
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

  const startTargetWithDefenderCheck = useCallback(
    (target: PendingInstallTarget) => {
      if (!defenderPref.prompted) {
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
    [defenderPref, executeInstall, executeInstallPack],
  );

  const queueOrStartTarget = useCallback(
    (target: PendingInstallTarget, isUpdateOrRollback: boolean) => {
      const targetId = target.kind === "mod" ? target.modId : target.packId;
      if (networkOffline || catalogueExpired30d) {
        const reason: ModQueuedReason = catalogueExpired30d ? "staleCatalogue" : "offline";
        setQueuedDownloads((prev) => ({
          ...prev,
          [targetId]:
            target.kind === "mod"
              ? { kind: "mod", modId: target.modId, version: target.version, reason }
              : { kind: "pack", packId: target.packId, partIds: target.partIds, reason },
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
      } else {
        startTargetWithDefenderCheck({
          kind: "pack",
          packId: item.packId,
          partIds: item.partIds,
        });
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

    for (const mod of modsSnapshot.mods) {
      if (installingMap[mod.id]) continue;
      const listing = listingById.get(mod.id);
      if (!listing || listing.kind !== "mod") continue;
      if (!shouldAutoUpdateMod(updatePrefs, mod.id)) continue;

      const updateStatus = resolveInstalledUpdate(
        mod.version,
        listing,
        readyGameBuild,
        allListings,
      );
      if (!updateStatus.updateWaiting || !updateStatus.recommendedVersion) continue;

      const attemptKey = `${mod.id}@${updateStatus.recommendedVersion}`;
      if (autoUpdatedAttemptedRef.current.has(attemptKey)) continue;
      autoUpdatedAttemptedRef.current.add(attemptKey);

      void executeInstall(mod.id, updateStatus.recommendedVersion, defenderPref.enabled);
    }
  }, [
    modsSnapshot,
    loadedCatalogue,
    allListings,
    readyGameBuild,
    networkOffline,
    catalogueExpired30d,
    updatePrefs,
    installingMap,
    defenderPref.enabled,
    executeInstall,
  ]);

  useEffect(() => {
    const interval = window.setInterval(() => {
      void Promise.all([
        bridge.refreshCatalogue(),
        bridge.downloadCounts().catch(() => null),
      ]).then(([next, counts]) => {
        setCatalogueStatus(next);
        if (counts) setDownloadCounts(counts);
      });
    }, AUTO_UPDATE_CHECK_INTERVAL_MS);
    return () => window.clearInterval(interval);
  }, []);

  const installedModIds = useMemo(
    () => (modsSnapshot?.mods ?? []).map((mod) => mod.id),
    [modsSnapshot],
  );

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
    (modId?: string, subject: ReportSubject = "mod") => {
      setOpenReport(null);
      setSupportOpen(false);
      setReportFormInitialSubject(subject);
      setReportFormInitialModId(subject === "launcher" ? null : (modId ?? null));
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
    }: {
      outcome: "submitted" | "queued";
      id: string;
      subject: ReportSubject;
      modId: string | null;
    }) => {
      setReportFormOpen(false);
      setOpenListingId(null);
      setOpenNewsId(null);
      setActivePage("reports");
      if (outcome === "queued") {
        setMyReportsOnly(true);
        setReportsFlashNotice({
          text: "Offline. Report saved to send when Redline reconnects.",
          queued: true,
        });
      } else {
        setMyReportsOnly(false);
        if (subject === "launcher") {
          if (reportScope === "mod" || reportScope === "installed") {
            setReportScope("launcher");
          }
        } else if (reportScope === "mod" && modId) {
          setReportSelectedModId(modId);
        }
        setReportsFlashNotice({
          text: "Report posted to the board.",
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
    ];
    if (import.meta.env.DEV) {
      base.push({ id: "parts", name: "Parts", icon: SlidersHorizontal });
    }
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
      );
      if (packState.installedPartIds.length === 0) return;

      if (!enabled) {
        const affected = findAffectedInstalledPacks(
          packState.installedPartIds,
          allListings,
          installedById,
          pack.id,
        );
        if (affected.length > 0) {
          setSharedPartPrompt({
            title: "Disable part?",
            affectedPackTitles: affected.map((item) => item.title),
            onProceed: () => {
              void executeSetManyEnabled(packState.installedPartIds, false);
            },
          });
          return;
        }
      }

      void executeSetManyEnabled(packState.installedPartIds, enabled);
    },
    [allListings, installedById, readyGameBuild, installingMap, executeSetManyEnabled],
  );

  const handleToggleMod = useCallback(
    (id: string, enabled: boolean) => {
      const pack = allListings.find((item) => item.id === id && item.kind === "pack");
      if (pack) {
        handleSetPackEnabled(id, enabled);
        return;
      }

      if (!enabled) {
        const affected = findAffectedInstalledPacks([id], allListings, installedById);
        if (affected.length > 0) {
          setSharedPartPrompt({
            title: "Disable part?",
            affectedPackTitles: affected.map((item) => item.title),
            onProceed: () => {
              void bridge.mods
                .setEnabled(id, false)
                .then((result) => setModsSnapshot(result.snapshot))
                .catch(() => void refreshMods());
            },
          });
          return;
        }
      }

      void bridge.mods
        .setEnabled(id, enabled)
        .then((result) => {
          setModsSnapshot(result.snapshot);
        })
        .catch(() => {
          void refreshMods();
        });
    },
    [allListings, installedById, handleSetPackEnabled, refreshMods],
  );

  const handleRequestInstall = useCallback(
    (modId: string, version: string | null) => {
      const isAlreadyInstalled = installedById.has(modId);
      queueOrStartTarget({ kind: "mod", modId, version }, isAlreadyInstalled);
    },
    [installedById, queueOrStartTarget],
  );

  const handleRequestInstallPack = useCallback(
    (packId: string, partIds: string[]) => {
      const hasAnyInstalled = partIds.some((id) => installedById.has(id));
      queueOrStartTarget({ kind: "pack", packId, partIds }, hasAnyInstalled);
    },
    [installedById, queueOrStartTarget],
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
        );
        const partIds =
          packState.installedPartIds.length > 0
            ? packState.installedPartIds
            : pack.parts.filter((part) => part.required).map((part) => part.modId);
        handleRequestInstallPack(pack.id, partIds);
        return;
      }
      handleRequestInstall(id, version);
    },
    [allListings, installedById, readyGameBuild, installingMap, handleRequestInstallPack, handleRequestInstall],
  );

  const handleRequestRemove = useCallback(
    (listing: CatalogueListing, isLocalOnly: boolean) => {
      if (listing.kind === "pack") {
        const packState = resolvePackInstalledState(
          listing,
          allListings,
          installedById,
          readyGameBuild,
          installingMap,
        );
        const targets = packState.installedPartIds;
        if (targets.length === 0) return;

        const affected = findAffectedInstalledPacks(
          targets,
          allListings,
          installedById,
          listing.id,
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

      const affected = findAffectedInstalledPacks([listing.id], allListings, installedById);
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
    [allListings, installedById, readyGameBuild, installingMap, executeRemoveMany, executeRemove],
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
        } else {
          void executeInstallPack(target.packId, target.partIds, saved.enabled);
        }
      })
      .catch(() => {
        setDefenderPref({ prompted: true, enabled: scan });
        if (target.kind === "mod") {
          void executeInstall(target.modId, target.version, scan);
        } else {
          void executeInstallPack(target.packId, target.partIds, scan);
        }
      });
  }, [defenderPrompt, defenderTick, executeInstall, executeInstallPack]);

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
    } finally {
      setRefreshingMods(false);
    }
  }, [refreshMods]);

  const handleCancelInstall = useCallback((modId: string) => {
    void bridge.mods.cancelInstall(modId).catch(() => {});
  }, []);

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
  }, []);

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

  if (!snapshot) {
    return <SetupFrame />;
  }

  if (needsFirstRun(snapshot)) {
    return (
      <FirstRunFlow
        key={`first-run-${snapshot.termsAcceptedVersion}-${snapshot.game.status}`}
        snapshot={snapshot}
        mode="first-run"
        onAcceptTerms={(crashReports) => bridge.setup.acceptTerms(crashReports)}
        onPickFolder={() => bridge.setup.pickGameFolder()}
        onConfirmFolder={(manualBuild) => bridge.setup.confirmGameFolder(manualBuild)}
        onComplete={(updated) => {
          setSnapshot(updated);
          setChangingFolder(false);
          setOpenListingId(null);
          setOpenNewsId(null);
          setActivePage("home");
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

  const isParts = activePage === "parts" && PartsPage !== null;
  const matchedCatalogueListing =
    !isParts && openListingId && loadedCatalogue
      ? (loadedCatalogue.listings.find((item) => item.id === openListingId) ?? null)
      : null;
  const matchedLocalMod =
    !isParts && openListingId && !matchedCatalogueListing
      ? (installedById.get(openListingId) ?? null)
      : null;
  const matchedMetadataListing =
    matchedLocalMod && loadedCatalogue
      ? (loadedCatalogue.listings.find((candidate) => {
          const a = matchedLocalMod.displayName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .trim();
          const b = candidate.title
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, " ")
            .trim();
          return a.length >= 3 && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));
        }) ?? null)
      : null;
  const openListing =
    matchedCatalogueListing ??
    (matchedLocalMod ? createLocalListingFallback(matchedLocalMod, matchedMetadataListing) : null);
  const openListingIsLocalOnly = matchedCatalogueListing === null && matchedLocalMod !== null;

  const openNewsPost =
    !isParts && openNewsId && loadedCatalogue
      ? (loadedCatalogue.news.find((post) => post.id === openNewsId) ?? null)
      : null;

  const openInstalledState = (() => {
    if (!openListing) return null;
    if (openListing.kind === "pack") {
      const packState = resolvePackInstalledState(
        openListing,
        allListings,
        installedById,
        readyGame.build,
        installingMap,
      );
      if (!packState.installed) return null;
      return {
        version: packState.version,
        on: packState.enabled,
        scanned: packState.scanned,
        updateWaiting: packState.updateWaiting,
        gameRunning: Boolean(modsSnapshot?.gameRunning),
        marked: packState.marked,
        markedLatestVersion: null,
      };
    }

    const diskMod = installedById.get(openListing.id);
    if (!diskMod) return null;

    const availability = openListingIsLocalOnly
      ? null
      : resolveListingAvailability(openListing, readyGame.build, allListings);
    const entry = installedEntries.find((item) => item.id === openListing.id);
    const updateStatus = openListingIsLocalOnly
      ? { updateWaiting: false, recommendedVersion: null }
      : resolveInstalledUpdate(
          diskMod.version,
          openListing,
          readyGame.build,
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
      updateWaiting: updateStatus.updateWaiting,
      gameRunning: Boolean(modsSnapshot?.gameRunning),
      marked:
        entry?.marked ??
        (readyGame.build !== null &&
          Boolean(
            openListing.versions
              .find((v) => v.version === diskMod.version)
              ?.notWorkingOn.includes(readyGame.build),
          )),
      markedLatestVersion,
    };
  })();

  const openRecommendedUpdateVersion = (() => {
    if (!openListing || openListingIsLocalOnly) return null;
    if (openListing.kind === "pack") return "pack-update";
    const diskMod = installedById.get(openListing.id);
    if (!diskMod) return null;
    return resolveInstalledUpdate(diskMod.version, openListing, readyGame.build, allListings)
      .recommendedVersion;
  })();

  const catalogueNotice = loadedCatalogue ? mostSevereNotice(loadedCatalogue.status) : null;
  const notice = isParts
    ? demo.notice !== "none"
      ? { level: demo.notice, message: NOTICE_SAMPLES[demo.notice] }
      : null
    : catalogueNotice
      ? { level: catalogueNotice.level, message: catalogueNotice.message }
      : null;

  // Play on a copied or non-Steam game is dimmed until the exe-start test (F7).
  const playReady = isParts ? demo.playReady : readyGame.source === "steam";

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
      await refreshMods();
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
    if (isParts || !playReady) return;
    setStopGameFailed(false);
    void bridge.mods
      .launchGame()
      .then(() => {
        setLaunchPolling(true);
        window.setTimeout(() => setLaunchPolling(false), POST_LAUNCH_POLL_MS);
        window.setTimeout(() => void refreshMods(), 2000);
      })
      .catch(() => {});
  }

  function handleStopGame() {
    if (isParts) {
      setDemo((current) => ({ ...current, playRunning: false }));
      return;
    }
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
    isParts && demo.pushed && PushedPage ? (
      // Its own boundary: a page that is still loading must not blank the window.
      <Suspense fallback={null}>
        <PushedPage onBack={() => setDemo((current) => ({ ...current, pushed: false }))} />
      </Suspense>
    ) : supportOpen ? (
      <SupportFormPage
        queuedRequests={queuedSupport}
        flushingOutbox={flushingOutbox}
        onBack={handleCloseSupport}
        onSubmit={handleSubmitSupport}
        onFlushOutbox={handleFlushOutbox}
        onCancelQueued={handleCancelQueuedSubmission}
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
        onSaveAttachment={handleSaveReportAttachment}
      />
    ) : reportFormOpen ? (
      <ReportFormPage
        key={reportFormKey}
        listings={allListings}
        installedMods={modsSnapshot?.mods ?? []}
        gameBuild={readyGame.build}
        launcherVersion={launcherVersion}
        initialModId={reportFormInitialModId}
        initialSubject={reportFormInitialSubject}
        onBack={handleCloseReportForm}
        onFindSimilar={handleFindSimilarReports}
        onOpenSimilarReport={handleOpenSimilarReport}
        onPickAttachments={handlePickReportAttachments}
        onRemoveDraftAttachment={handleRemoveDraftAttachment}
        onClearDraftAttachments={handleClearDraftAttachments}
        onPrepareRecentLog={handlePrepareRecentLog}
        onPrepareLauncherLog={handlePrepareLauncherLog}
        onSubmit={handleSubmitBugReport}
        onDone={handleReportFormDone}
      />
    ) : openNewsPost ? (
      <NewsPage post={openNewsPost} onBack={() => setOpenNewsId(null)} />
    ) : openListing ? (
      <ModPage
        listing={openListing}
        allListings={allListings}
        gameBuild={readyGame.build}
        favourite={favourites.has(openListing.id)}
        downloadCounts={downloadCounts[openListing.id]}
        reportCount={openListingIsLocalOnly ? undefined : (reportCounts[openListing.id] ?? 0)}
        onOpenReports={
          openListingIsLocalOnly
            ? undefined
            : () => {
                setOpenListingId(null);
                setOpenNewsId(null);
                setMyReportsOnly(false);
                setReportScope("mod");
                setReportSelectedModId(openListing.id);
                setActivePage("reports");
              }
        }
        onReportBug={
          openListingIsLocalOnly ? undefined : () => handleOpenNewReport(openListing.id)
        }
        localOnly={openListingIsLocalOnly}
        installed={openInstalledState}
        installedById={installedById}
        installing={installingMap[openListing.id] ?? null}
        installError={installErrors[openListing.id] ?? null}
        defenderNotice={defenderNotices[openListing.id] ?? null}
        queuedReason={queuedDownloads[openListing.id]?.reason ?? null}
        onCancelQueued={() => handleCancelQueued(openListing.id)}
        onCancelInstall={() => handleCancelInstall(openListing.id)}
        onBack={() => setOpenListingId(null)}
        onToggleFavourite={(next) => handleToggleFavourite(openListing.id, next)}
        onOpenListing={(listingId) => {
          setOpenNewsId(null);
          setOpenListingId(listingId);
        }}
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
          openListingIsLocalOnly
            ? undefined
            : () => {
                const previous = lastInstallAttempt[openListing.id];
                if (previous?.target.kind === "pack") {
                  void executeInstallPack(
                    previous.target.packId,
                    previous.target.partIds,
                    previous.scanWithDefender,
                  );
                } else {
                  void executeInstall(
                    openListing.id,
                    previous?.target.kind === "mod" ? previous.target.version : null,
                    previous?.scanWithDefender ?? defenderPref.enabled,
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
        onOpenFolder={handleOpenModsFolder}
        autoUpdateMode={
          openListingIsLocalOnly || openListing.kind !== "mod"
            ? undefined
            : resolveAutoUpdateMode(updatePrefs, openListing.id)
        }
        onChangeAutoUpdateMode={
          openListingIsLocalOnly || openListing.kind !== "mod"
            ? undefined
            : (mode) => handleChangeModAutoUpdateMode(openListing.id, mode)
        }
      />
    ) : undefined;

  return (
    <>
      <Frame
        pages={pages}
        active={activePage}
        onNavigate={handleNavigate}
        onSettings={() => setSettingsOpen(true)}
        notice={notice}
        offline={isParts ? demo.offline : isOfflineIndicator}
        offlineText={isParts ? undefined : offlineHoverText}
        play={{
          ready: playReady,
          running: isParts ? demo.playRunning : Boolean(modsSnapshot?.gameRunning),
          stopping: isParts ? false : stoppingGame,
          stopFailed: isParts ? false : stopGameFailed,
          warning: isParts ? demo.playWarning : playWarning,
          onPlay: handlePlay,
          onStop: handleStopGame,
        }}
        glass={demo.glass}
        backdrop={modBackdrop}
        pushed={pushedContent}
      >
        {isParts && PartsPage ? (
          <Suspense fallback={null}>
            <PartsPage demo={demo} onDemoChange={setDemo} />
          </Suspense>
        ) : activePage === "home" ? (
          <HomePage
            catalogueStatus={catalogueStatus}
            installedEntries={installedEntries}
            installedById={installedById}
            installing={installingMap}
            gameBuild={readyGame.build}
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
            snapshot={modsSnapshot}
            listings={allListings}
            gameBuild={readyGame.build}
            favourites={favourites}
            installing={installingMap}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            onToggleMod={handleToggleMod}
            onTogglePack={handleSetPackEnabled}
            onUpdateMod={handleUpdateModOrPack}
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
            flushingOutbox={flushingOutbox}
            flashNotice={reportsFlashNotice}
            onDismissFlashNotice={() => setReportsFlashNotice(null)}
          />
        ) : (
          <BrowsePage
            catalogueStatus={catalogueStatus}
            gameBuild={readyGame.build}
            favourites={favourites}
            downloadCounts={downloadCounts}
            installedById={installedById}
            installing={installingMap}
            gameRunning={Boolean(modsSnapshot?.gameRunning)}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            offlineNotice={offlineBannerText}
            onRefreshCatalogue={() => void handleRefreshCatalogue()}
            refreshingCatalogue={refreshingCatalogue}
            onToggleFavourite={handleToggleFavourite}
            onToggleMod={handleToggleMod}
            onUpdateMod={handleUpdateModOrPack}
            onOpenListing={(listingId) => {
              setOpenNewsId(null);
              setOpenListingId(listingId);
            }}
            onRetryCatalogue={handleRetryCatalogue}
          />
        )}
      </Frame>

      {/* Settings sheet (Plan 6 temporary home for Game folder/build & Auto-update; expanded in Plan 11). */}
      <Sheet title="Settings" open={settingsOpen} onClose={() => setSettingsOpen(false)}>
        <div className="flex flex-col gap-8 p-6">
          <GameStatusPage
            snapshot={snapshot}
            game={readyGame}
            rechecking={rechecking}
            onChangeFolder={() => {
              setSettingsOpen(false);
              setChangingFolder(true);
            }}
            onRecheck={() => void handleRecheck()}
            onResetFirstRun={
              bridge.setup.resetFirstRun ? () => void handleResetFirstRun() : undefined
            }
          />

          <section className="flex max-w-[720px] flex-col gap-4 border-t border-line pt-6">
            <SectionTitle>Downloads</SectionTitle>
            <div className="rounded-2xl border border-line bg-raised/40 p-5">
              <ScanFileRow onScan={() => bridge.mods.scanFile()} />
            </div>
          </section>

          <section className="flex max-w-[720px] flex-col gap-4 border-t border-line pt-6">
            <SectionTitle>Updates</SectionTitle>
            <div className="flex flex-col gap-4 rounded-2xl border border-line bg-raised/40 p-5">
              <div className="flex items-center justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                  <span className="text-body text-text">Auto-update mods</span>
                  <span className="text-small text-second">
                    Applies while the game is closed. Marked updates are skipped.
                  </span>
                </div>
                <Switch
                  checked={updatePrefs.autoUpdateEnabled}
                  onChange={(next) => {
                    if (next && !updatePrefs.autoUpdateEnabled) {
                      setConfirmAutoUpdateOpen(true);
                    } else {
                      persistUpdatePrefs({ ...updatePrefs, autoUpdateEnabled: false });
                    }
                  }}
                  label="Auto-update mods"
                />
              </div>

              <div className="flex items-center justify-between gap-4 border-t border-line pt-4">
                <div className="flex flex-col gap-0.5">
                  <span className="text-body text-text">Warn about save versions</span>
                  <span className="text-small text-second">
                    Ask before updating or installing an older version.
                  </span>
                </div>
                <Switch
                  checked={updatePrefs.saveVersionWarning}
                  onChange={(saveVersionWarning) =>
                    persistUpdatePrefs({ ...updatePrefs, saveVersionWarning })
                  }
                  label="Warn about save versions"
                />
              </div>
            </div>
          </section>
          <section className="flex max-w-[720px] flex-col gap-4 border-t border-line pt-6">
            <SectionTitle>Support</SectionTitle>
            <div className="flex flex-wrap items-center justify-between gap-4 rounded-2xl border border-line bg-raised/40 p-5">
              <div className="flex flex-col gap-0.5">
                <span className="text-body text-text">Need help or want to appeal?</span>
                <span className="text-small text-second">
                  Send a support request directly to the Redline admin.
                </span>
              </div>
              <Button variant="plain" icon={LifeBuoy} onClick={handleOpenSupport}>
                Contact support
              </Button>
            </div>
          </section>
        </div>
      </Sheet>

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
