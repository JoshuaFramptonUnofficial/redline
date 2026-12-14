import { lazy, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { Compass, Home, LayoutGrid } from "lucide-react";
import { bridge } from "@/bridge";
import type { CatalogueStatus, SetupSnapshot } from "@/bridge/types";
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

// The parts page shows every part in every state (docs/archive/PLAN-02-THE-PARTS.md, D8).
// It is a developer's page, so a release build carries neither it nor its pictures.
const PartsPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PartsPage })))
  : null;
const PushedPage = import.meta.env.DEV
  ? lazy(() => import("@/parts/parts-page").then((module) => ({ default: module.PushedExample })))
  : null;

const PAGES: PageEntry[] = import.meta.env.DEV
  ? [
      { id: "browse", name: "Browse", icon: Compass },
      { id: "game", name: "Game", icon: Home },
      { id: "parts", name: "Parts", icon: LayoutGrid },
    ]
  : [
      { id: "browse", name: "Browse", icon: Compass },
      { id: "game", name: "Game", icon: Home },
    ];

const START_DEMO: FrameDemo = {
  notice: "none",
  offline: false,
  playReady: true,
  glass: true,
  pushed: false,
};

function needsFirstRun(snapshot: SetupSnapshot): boolean {
  return (
    snapshot.termsAcceptedVersion < snapshot.termsVersion ||
    snapshot.game.status !== "ready"
  );
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SetupSnapshot | null>(null);
  const [changingFolder, setChangingFolder] = useState(false);
  const [activePage, setActivePage] = useState<string>("browse");
  const [rechecking, setRechecking] = useState(false);
  const [demo, setDemo] = useState<FrameDemo>(START_DEMO);
  const [catalogueStatus, setCatalogueStatus] = useState<CatalogueStatus | null>(null);
  const [favouritesList, setFavouritesList] = useState<string[]>([]);
  const [viewMode, setViewMode] = useState<BrowseViewMode>("tiles");
  const [openListingId, setOpenListingId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void Promise.all([
      bridge.setup.state(),
      bridge.catalogue(),
      bridge.favourites.list().catch(() => [] as string[]),
    ]).then(([nextSetup, nextCatalogue, nextFavourites]) => {
      if (cancelled) return;
      setSnapshot(nextSetup);
      setCatalogueStatus(nextCatalogue);
      setFavouritesList(nextFavourites);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  const favourites = useMemo(() => new Set(favouritesList), [favouritesList]);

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
          setActivePage("browse");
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
  const loadedCatalogue =
    catalogueStatus && catalogueStatus.state !== "failed" ? catalogueStatus.catalogue : null;
  const openListing =
    !isParts && openListingId && loadedCatalogue
      ? (loadedCatalogue.listings.find((item) => item.id === openListingId) ?? null)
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

  // Pre-blurred dimmed backdrop from the open mod's main picture (Plan 4, D9).
  const modBackdrop = openListing
    ? resolvePictureUrl(openListing.screenshots[0]) || null
    : null;

  async function handleRecheck() {
    setRechecking(true);
    try {
      const updated = await bridge.setup.recheckGame();
      setSnapshot(updated);
    } finally {
      setRechecking(false);
    }
  }

  async function handleResetFirstRun() {
    if (!bridge.setup.resetFirstRun) return;
    const updated = await bridge.setup.resetFirstRun();
    setChangingFolder(false);
    setOpenListingId(null);
    setActivePage("browse");
    setSnapshot(updated);
  }

  const pushedContent =
    isParts && demo.pushed && PushedPage ? (
      // Its own boundary: a page that is still loading must not blank the window.
      <Suspense fallback={null}>
        <PushedPage onBack={() => setDemo((current) => ({ ...current, pushed: false }))} />
      </Suspense>
    ) : openListing && loadedCatalogue ? (
      <ModPage
        listing={openListing}
        allListings={loadedCatalogue.listings}
        gameBuild={readyGame.build}
        favourite={favourites.has(openListing.id)}
        onBack={() => setOpenListingId(null)}
        onToggleFavourite={(next) => handleToggleFavourite(openListing.id, next)}
        onOpenListing={(listingId) => setOpenListingId(listingId)}
      />
    ) : undefined;

  return (
    <Frame
      pages={PAGES}
      active={activePage}
      onNavigate={handleNavigate}
      notice={notice}
      offline={isParts ? demo.offline : catalogueOffline}
      play={{ ready: playReady, onPlay: () => {} }}
      glass={demo.glass}
      backdrop={modBackdrop}
      pushed={pushedContent}
    >
      {isParts && PartsPage ? (
        <Suspense fallback={null}>
          <PartsPage demo={demo} onDemoChange={setDemo} />
        </Suspense>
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
          viewMode={viewMode}
          onViewModeChange={setViewMode}
          onToggleFavourite={handleToggleFavourite}
          onOpenListing={(listingId) => setOpenListingId(listingId)}
          onRetryCatalogue={handleRetryCatalogue}
        />
      )}
    </Frame>
  );
}
