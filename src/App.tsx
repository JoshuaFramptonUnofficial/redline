import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Compass, Home, LayoutGrid, SlidersHorizontal } from "lucide-react";
import { bridge } from "@/bridge";
import type {
  CatalogueStatus,
  DefenderPreference,
  InstalledModInfo,
  InstalledModsSnapshot,
  InstallProgressEvent,
  SetupSnapshot,
} from "@/bridge/types";
import { Confirm, TickBox } from "@/parts/controls";
import { Frame, mostSevereNotice, SetupFrame } from "@/parts/frame";
import type { PageEntry } from "@/parts/frame";
import type { FrameDemo } from "@/parts/parts-page";
import { NOTICE_SAMPLES } from "@/parts/parts-page/notice-samples";
import {
  BrowsePage,
  isCatalogueStale,
  resolvePictureUrl,
  type BrowseViewMode,
} from "@/screens/browse";
import { FirstRunFlow } from "@/screens/first-run";
import { GameStatusPage } from "@/screens/game-status";
import { ModPage } from "@/screens/mod-page";
import {
  buildInstalledModEntries,
  countWaitingUpdates,
  createLocalListingFallback,
  MyModsPage,
} from "@/screens/my-mods";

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
  glass: true,
  pushed: false,
};

type QueuedModAction =
  | { type: "install"; modId: string; version: string | null; scanWithDefender: boolean }
  | { type: "remove"; modId: string };

interface PendingDefenderPrompt {
  modId: string;
  version: string | null;
}

function needsFirstRun(snapshot: SetupSnapshot): boolean {
  return (
    snapshot.termsAcceptedVersion < snapshot.termsVersion ||
    snapshot.game.status !== "ready"
  );
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null);
  const [changingFolder, setChangingFolder] = useState(false);
  const [activePage, setActivePage] = useState<string>("my-mods");
  const [rechecking, setRechecking] = useState(false);
  const [demo, setDemo] = useState<FrameDemo>(START_DEMO);
  const [catalogueStatus, setCatalogueStatus] = useState<CatalogueStatus | null>(null);
  const [favouritesList, setFavouritesList] = useState<string[]>([]);
  const [viewMode, setViewMode] = useState<BrowseViewMode>("tiles");
  const [openListingId, setOpenListingId] = useState<string | null>(null);

  const [modsSnapshot, setModsSnapshot] = useState<InstalledModsSnapshot | null>(null);
  const [refreshingMods, setRefreshingMods] = useState(false);
  const [defenderPref, setDefenderPref] = useState<DefenderPreference>({
    prompted: false,
    enabled: true,
  });
  const [installingMap, setInstallingMap] = useState<Record<string, InstallProgressEvent>>({});
  const [installErrors, setInstallErrors] = useState<Record<string, string>>({});
  const [defenderNotices, setDefenderNotices] = useState<Record<string, string>>({});
  const [lastInstallAttempt, setLastInstallAttempt] = useState<
    Record<string, { version: string | null; scanWithDefender: boolean }>
  >({});

  const [defenderPrompt, setDefenderPrompt] = useState<PendingDefenderPrompt | null>(null);
  const [defenderTick, setDefenderTick] = useState(true);

  const [gameOpenPrompt, setGameOpenPrompt] = useState<QueuedModAction | null>(null);
  const [closingGame, setClosingGame] = useState(false);
  const [closeGameError, setCloseGameError] = useState<string | null>(null);
  const [waitingForClose, setWaitingForClose] = useState<QueuedModAction | null>(null);

  const openListingIdRef = useRef<string | null>(openListingId);
  openListingIdRef.current = openListingId;

  const refreshMods = useCallback(async () => {
    try {
      const next = await bridge.mods.list();
      setModsSnapshot(next);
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
      bridge.favourites.list().catch(() => [] as string[]),
      bridge.mods.list().catch(() => null),
      bridge.mods.defenderPreference().catch(() => ({ prompted: false, enabled: true })),
    ]).then(([nextSetup, nextCatalogue, nextFavourites, nextMods, nextDefender]) => {
      if (cancelled) return;
      setSnapshot(nextSetup);
      setCatalogueStatus(nextCatalogue);
      setFavouritesList(nextFavourites);
      if (nextMods) setModsSnapshot(nextMods);
      setDefenderPref(nextDefender);
      setDefenderTick(nextDefender.enabled);
    });
    return () => {
      cancelled = true;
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
        [modId]: { version, scanWithDefender },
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
        } else if (result.defenderNotice) {
          const notice = result.defenderNotice;
          setDefenderNotices((prev) => ({ ...prev, [modId]: notice }));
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

  const loadedCatalogue =
    catalogueStatus && catalogueStatus.state !== "failed" ? catalogueStatus.catalogue : null;

  // Poll while the game runs or an action is queued so switches unlock and queued actions run on exit (§3.2, F4).
  const shouldPollGame = Boolean(modsSnapshot?.gameRunning) || waitingForClose !== null;
  useEffect(() => {
    if (!shouldPollGame) return;
    let active = true;
    const timer = window.setInterval(() => {
      void refreshMods().then((latest) => {
        if (!active || !latest) return;
        if (!latest.gameRunning && waitingForClose) {
          const action = waitingForClose;
          setWaitingForClose(null);
          if (action.type === "install") {
            void executeInstall(action.modId, action.version, action.scanWithDefender);
          } else {
            const inCatalogue =
              loadedCatalogue?.listings.some((item) => item.id === action.modId) ?? false;
            void executeRemove(action.modId, !inCatalogue);
          }
        }
      });
    }, 2000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [shouldPollGame, waitingForClose, refreshMods, executeInstall, executeRemove, loadedCatalogue]);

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
      listings: loadedCatalogue?.listings ?? [],
      gameBuild: readyGameBuild,
      favourites,
      installing: installingMap,
      duplicateIds: modsSnapshot.duplicateIds,
    });
  }, [modsSnapshot, loadedCatalogue, readyGameBuild, favourites, installingMap]);

  const waitingUpdateCount = useMemo(
    () => countWaitingUpdates(installedEntries),
    [installedEntries],
  );

  const pages: PageEntry[] = useMemo(() => {
    const base: PageEntry[] = [
      {
        id: "my-mods",
        name: "My Mods",
        icon: LayoutGrid,
        count: waitingUpdateCount > 0 ? waitingUpdateCount : undefined,
      },
      { id: "browse", name: "Browse", icon: Compass },
      { id: "game", name: "Game", icon: Home },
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

  const handleToggleMod = useCallback((modId: string, enabled: boolean) => {
    void bridge.mods
      .setEnabled(modId, enabled)
      .then((result) => {
        setModsSnapshot(result.snapshot);
      })
      .catch(() => {
        void refreshMods();
      });
  }, [refreshMods]);

  const handleRequestInstall = useCallback(
    (modId: string, version: string | null) => {
      if (!defenderPref.prompted) {
        setDefenderTick(defenderPref.enabled);
        setDefenderPrompt({ modId, version });
        return;
      }
      void executeInstall(modId, version, defenderPref.enabled);
    },
    [defenderPref, executeInstall],
  );

  const handleConfirmDefenderPrompt = useCallback(() => {
    if (!defenderPrompt) return;
    const { modId, version } = defenderPrompt;
    const scan = defenderTick;
    setDefenderPrompt(null);
    void bridge.mods
      .setDefenderPreference(scan)
      .then((saved) => {
        setDefenderPref(saved);
        void executeInstall(modId, version, saved.enabled);
      })
      .catch(() => {
        setDefenderPref({ prompted: true, enabled: scan });
        void executeInstall(modId, version, scan);
      });
  }, [defenderPrompt, defenderTick, executeInstall]);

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
      if (action.type === "install") {
        void executeInstall(action.modId, action.version, action.scanWithDefender);
      } else {
        const inCatalogue =
          loadedCatalogue?.listings.some((item) => item.id === action.modId) ?? false;
        void executeRemove(action.modId, !inCatalogue);
      }
    } catch (error) {
      setCloseGameError(
        typeof error === "string"
          ? error
          : "The game didn't close on its own. Close it and try again.",
      );
    } finally {
      setClosingGame(false);
    }
  }, [gameOpenPrompt, refreshMods, executeInstall, executeRemove, loadedCatalogue]);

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

  const handleOpenModsFolder = useCallback(() => {
    void bridge.mods.openModsFolder().catch(() => {});
  }, []);

  const handleRetryCatalogue = useCallback(() => {
    setCatalogueStatus(null);
    void bridge.refreshCatalogue().then((next) => {
      setCatalogueStatus(next);
    });
  }, []);

  const handleNavigate = useCallback((pageId: string) => {
    setOpenListingId(null);
    setActivePage(pageId);
  }, []);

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
          setActivePage("my-mods");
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
          const a = matchedLocalMod.displayName.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          const b = candidate.title.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
          return a.length >= 3 && (a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `));
        }) ?? null)
      : null;
  const openListing =
    matchedCatalogueListing ??
    (matchedLocalMod ? createLocalListingFallback(matchedLocalMod, matchedMetadataListing) : null);
  const openListingIsLocalOnly = matchedCatalogueListing === null && matchedLocalMod !== null;

  const openInstalledEntry = openListing
    ? (installedEntries.find((entry) => entry.id === openListing.id) ?? null)
    : null;
  const openInstalledState = openInstalledEntry
    ? {
        version: openInstalledEntry.version,
        on: openInstalledEntry.enabled,
        scanned: openInstalledEntry.scanned,
        updateWaiting: openInstalledEntry.updateWaiting,
        gameRunning: Boolean(modsSnapshot?.gameRunning),
      }
    : null;

  const catalogueNotice = loadedCatalogue ? mostSevereNotice(loadedCatalogue.status) : null;
  const notice = isParts
    ? demo.notice !== "none"
      ? { level: demo.notice, message: NOTICE_SAMPLES[demo.notice] }
      : null
    : catalogueNotice
      ? { level: catalogueNotice.level, message: catalogueNotice.message }
      : null;

  const catalogueOffline =
    catalogueStatus?.state === "failed" ||
    (catalogueStatus?.state === "verified" &&
      catalogueStatus.source !== "dev" &&
      (Boolean(catalogueStatus.stale) || isCatalogueStale(catalogueStatus.catalogue.generatedAt)));

  // Play on a copied or non-Steam game is dimmed until the exe-start test (F7).
  const playReady = isParts ? demo.playReady : readyGame.source === "steam";

  // Pre-blurred dimmed backdrop from the open mod's main picture (Plan 4 D9, fixed in Plan 5 D8).
  const modBackdrop = openListing
    ? resolvePictureUrl(openListing.screenshots[0]) || null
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
    setChangingFolder(false);
    setOpenListingId(null);
    setActivePage("my-mods");
    setSnapshot(updated);
  }

  function handlePlay() {
    if (isParts || !playReady) return;
    void bridge.mods
      .launchGame()
      .then(() => {
        window.setTimeout(() => void refreshMods(), 2500);
      })
      .catch(() => {});
  }

  const pushedContent =
    isParts && demo.pushed && PushedPage ? (
      // Its own boundary: a page that is still loading must not blank the window.
      <Suspense fallback={null}>
        <PushedPage onBack={() => setDemo((current) => ({ ...current, pushed: false }))} />
      </Suspense>
    ) : openListing ? (
      <ModPage
        listing={openListing}
        allListings={loadedCatalogue?.listings ?? []}
        gameBuild={readyGame.build}
        favourite={favourites.has(openListing.id)}
        localOnly={openListingIsLocalOnly}
        installed={openInstalledState}
        installing={installingMap[openListing.id] ?? null}
        installError={installErrors[openListing.id] ?? null}
        defenderNotice={defenderNotices[openListing.id] ?? null}
        onCancelInstall={() => handleCancelInstall(openListing.id)}
        onBack={() => setOpenListingId(null)}
        onToggleFavourite={(next) => handleToggleFavourite(openListing.id, next)}
        onOpenListing={(listingId) => setOpenListingId(listingId)}
        onInstall={
          openListingIsLocalOnly
            ? undefined
            : (version) => handleRequestInstall(openListing.id, version)
        }
        onRetryInstall={
          openListingIsLocalOnly
            ? undefined
            : () => {
                const previous = lastInstallAttempt[openListing.id];
                void executeInstall(
                  openListing.id,
                  previous?.version ?? null,
                  previous?.scanWithDefender ?? defenderPref.enabled,
                );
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
        onUpdate={
          openInstalledEntry?.recommendedVersion
            ? () => handleRequestInstall(openListing.id, openInstalledEntry.recommendedVersion)
            : undefined
        }
        onRemove={() => void executeRemove(openListing.id, openListingIsLocalOnly)}
        onOpenFolder={handleOpenModsFolder}
      />
    ) : undefined;

  return (
    <>
      <Frame
        pages={pages}
        active={activePage}
        onNavigate={handleNavigate}
        notice={notice}
        offline={isParts ? demo.offline : catalogueOffline}
        play={{ ready: playReady, onPlay: handlePlay }}
        glass={demo.glass}
        backdrop={modBackdrop}
        pushed={pushedContent}
      >
        {isParts && PartsPage ? (
          <Suspense fallback={null}>
            <PartsPage demo={demo} onDemoChange={setDemo} />
          </Suspense>
        ) : activePage === "my-mods" ? (
          <MyModsPage
            snapshot={modsSnapshot}
            listings={loadedCatalogue?.listings ?? []}
            gameBuild={readyGame.build}
            favourites={favourites}
            installing={installingMap}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            onToggleMod={handleToggleMod}
            onUpdateMod={(modId, version) => handleRequestInstall(modId, version)}
            onToggleFavourite={handleToggleFavourite}
            onOpenMod={(modId) => setOpenListingId(modId)}
            onOpenModsFolder={handleOpenModsFolder}
            onRefresh={() => void handleManualRefreshMods()}
            refreshing={refreshingMods}
            onBrowse={() => setActivePage("browse")}
          />
        ) : activePage === "game" ? (
          <GameStatusPage
            snapshot={snapshot}
            game={readyGame}
            rechecking={rechecking}
            onChangeFolder={() => setChangingFolder(true)}
            onRecheck={() => void handleRecheck()}
            onResetFirstRun={
              bridge.setup.resetFirstRun ? () => void handleResetFirstRun() : undefined
            }
          />
        ) : (
          <BrowsePage
            catalogueStatus={catalogueStatus}
            gameBuild={readyGame.build}
            favourites={favourites}
            installedById={installedById}
            installing={installingMap}
            gameRunning={Boolean(modsSnapshot?.gameRunning)}
            viewMode={viewMode}
            onViewModeChange={setViewMode}
            onToggleFavourite={handleToggleFavourite}
            onToggleMod={handleToggleMod}
            onUpdateMod={(modId, version) => handleRequestInstall(modId, version)}
            onOpenListing={(listingId) => setOpenListingId(listingId)}
            onRetryCatalogue={handleRetryCatalogue}
          />
        )}
      </Frame>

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
