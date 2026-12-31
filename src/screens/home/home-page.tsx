import { useMemo, useState } from "react";
import { CloudOff, Plus, RefreshCw } from "lucide-react";
import type { CatalogueStatus, InstallProgressEvent } from "@/bridge/types";
import { creatorLine } from "@/catalogue/creators";
import type { InstalledItem } from "@/catalogue/installed-match";
import { listingLabels } from "@/catalogue/labels";
import { EmptyState, SectionTitle } from "@/parts/blocks";
import {
  Button,
  Segmented,
  type SegmentedOption,
} from "@/parts/controls";
import { Tile, TileGrid, type TileState } from "@/parts/tile";
import {
  resolvePictureUrl,
  type DownloadCountsMap,
} from "@/screens/browse";
import { formatShortDate } from "@/screens/mod-page";
import {
  entryTileState,
  LOCAL_MOD_PICTURE,
  resolveInstalledUpdate,
  resolveInstalledVersionMarks,
  resolvePackInstalledState,
  type InstalledModEntry,
} from "@/screens/my-mods";
import {
  selectHomeFeatured,
  selectHomeNews,
  selectHomeTrending,
  selectHomeYourMods,
  type HomeTrendingSort,
} from "./home-logic";

const TRENDING_SORT_OPTIONS: SegmentedOption[] = [
  { id: "popular", label: "Popular" },
  { id: "downloads", label: "Downloads" },
];

function isHomeTrendingSort(value: string): value is HomeTrendingSort {
  return value === "popular" || value === "downloads";
}

export interface HomePageProps {
  catalogueStatus: CatalogueStatus | null;
  installedEntries: readonly InstalledModEntry[];
  installedById: ReadonlyMap<string, InstalledItem>;
  /** Packs installed through Redline (their tiles show as installed). */
  installedPacks?: readonly string[];
  installing: Readonly<Record<string, InstallProgressEvent>>;
  gameBuild: number | null;
  gameRunning: boolean;
  favourites: ReadonlySet<string>;
  downloadCounts?: DownloadCountsMap;
  offlineNotice?: string | null;
  onRefreshCatalogue?: () => void;
  refreshingCatalogue?: boolean;
  onOpenListing: (listingId: string) => void;
  onOpenNews: (newsId: string) => void;
  onBrowse: () => void;
  onToggleMod: (modId: string, enabled: boolean) => void;
  onUpdateMod: (modId: string, version: string) => void;
  onToggleFavourite: (modId: string, favourite: boolean) => void;
  onRetryCatalogue: () => void;
}

export function HomePage({
  catalogueStatus,
  installedEntries,
  installedById,
  installedPacks,
  installing,
  gameBuild,
  gameRunning,
  favourites,
  downloadCounts,
  offlineNotice = null,
  onRefreshCatalogue,
  refreshingCatalogue = false,
  onOpenListing,
  onOpenNews,
  onBrowse,
  onToggleMod,
  onUpdateMod,
  onToggleFavourite,
  onRetryCatalogue,
}: HomePageProps) {
  const [trendingSort, setTrendingSort] = useState<HomeTrendingSort>("popular");
  const [failedNewsPictures, setFailedNewsPictures] = useState<
    Record<string, true>
  >({});

  const catalogue =
    catalogueStatus !== null && catalogueStatus.state !== "failed"
      ? catalogueStatus.catalogue
      : null;

  const allListings = useMemo(
    () => catalogue?.listings ?? [],
    [catalogue],
  );

  const yourMods = useMemo(
    () => selectHomeYourMods(installedEntries, 5),
    [installedEntries],
  );

  const newsPosts = useMemo(
    () => selectHomeNews(catalogue?.news ?? []),
    [catalogue],
  );

  const featured = useMemo(
    () =>
      selectHomeFeatured(allListings, {
        gameBuild,
        downloadCounts,
        favourites,
      }),
    [allListings, gameBuild, downloadCounts, favourites],
  );

  const trending = useMemo(
    () =>
      selectHomeTrending(allListings, {
        gameBuild,
        sort: trendingSort,
        downloadCounts,
        favourites,
        limit: 4,
      }),
    [allListings, gameBuild, trendingSort, downloadCounts, favourites],
  );

  const hasAnySection =
    yourMods.length > 0 ||
    newsPosts.length > 0 ||
    featured !== null ||
    trending.length > 0;

  if (!hasAnySection && catalogueStatus === null) {
    return <div className="min-h-full" aria-busy="true" />;
  }

  function markNewsPictureFailed(newsId: string) {
    setFailedNewsPictures((prev) =>
      prev[newsId] ? prev : { ...prev, [newsId]: true },
    );
  }

  function buildListingTile(item: (typeof trending)[number]) {
    const { listing, availability, favourite } = item;

    if (listing.kind === "pack") {
      const packState = resolvePackInstalledState(
        listing,
        allListings,
        installedById,
        gameBuild,
        installing,
        installedPacks,
      );
      const isInstalled = packState.installed;
      const updateWaiting = isInstalled && packState.updateWaiting;
      const version = isInstalled
        ? packState.version ||
          availability.recommendedVersion?.version ||
          availability.latestVersion?.version
        : availability.recommendedVersion?.version ??
          availability.latestVersion?.version;

      const state: TileState = {
        installed: isInstalled,
        on: isInstalled ? packState.enabled : false,
        kind: "pack",
        update: updateWaiting,
        marked: isInstalled ? packState.marked : availability.marked,
        needsNewerGame: isInstalled
          ? packState.needsNewerGame
          : availability.needsNewerGame,
        missingParts: isInstalled && packState.missingRequiredPartIds.length > 0,
        installing:
          packState.installingPercent ?? installing[listing.id]?.percent ?? null,
        favourite,
        // FIRST-BUILD-SPEC F2: Trending never shows the green Defender shield.
        scanned: false,
        gameRunning,
      };

      return {
        listing,
        state,
        version,
        onToggle: isInstalled
          ? (next: boolean) => onToggleMod(listing.id, next)
          : undefined,
        onUpdate: updateWaiting
          ? () => onUpdateMod(listing.id, packState.version || "pack-update")
          : undefined,
      };
    }

    const installed = installedById.get(listing.id);
    const activeInstall = installing[listing.id];
    const updateStatus = installed
      ? resolveInstalledUpdate(
          installed,
          listing,
          gameBuild,
          allListings,
          availability,
        )
      : { updateWaiting: false, recommendedVersion: null };
    const installedMarks = installed
      ? resolveInstalledVersionMarks(installed.version, listing, gameBuild)
      : null;

    const state: TileState = {
      installed: Boolean(installed),
      on: installed?.enabled ?? false,
      kind: listing.kind,
      update: updateStatus.updateWaiting,
      marked: installedMarks ? installedMarks.marked : availability.marked,
      needsNewerGame: installedMarks
        ? installedMarks.needsNewerGame
        : availability.needsNewerGame,
      pulledUnsafe: installed?.pulled === "unsafe",
      installing: activeInstall ? activeInstall.percent : null,
      favourite,
      // FIRST-BUILD-SPEC F2: Trending never shows the green Defender shield.
      scanned: false,
      gameRunning,
    };

    const version = installed
      ? installed.version.trim() ||
        availability.recommendedVersion?.version ||
        availability.latestVersion?.version
      : availability.recommendedVersion?.version ??
        availability.latestVersion?.version;

    const recommended = updateStatus.recommendedVersion;

    return {
      listing,
      state,
      version,
      onToggle: installed
        ? (next: boolean) => onToggleMod(listing.id, next)
        : undefined,
      onUpdate:
        updateStatus.updateWaiting && recommended
          ? () => onUpdateMod(listing.id, recommended)
          : undefined,
    };
  }

  return (
    <div className="flex min-h-full flex-col gap-8 pb-16">
      {offlineNotice && offlineNotice.trim().length > 0 && (
        <div
          role="status"
          className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised px-4 py-2.5"
        >
          <div className="flex min-w-0 flex-1 items-center gap-2.5 text-body text-text">
            <CloudOff
              className="size-4 shrink-0 text-second"
              aria-hidden="true"
            />
            <span>{offlineNotice}</span>
          </div>
          {onRefreshCatalogue && (
            <Button
              variant="plain"
              icon={RefreshCw}
              onClick={onRefreshCatalogue}
              disabled={refreshingCatalogue}
            >
              Refresh
            </Button>
          )}
        </div>
      )}

      {!hasAnySection ? (
        catalogueStatus?.state === "failed" ? (
          <EmptyState
            title="Can't reach the mods list."
            action={{ label: "Retry", onClick: onRetryCatalogue }}
          />
        ) : (
          <EmptyState
            title="No mods yet"
            action={{ label: "Browse", onClick: onBrowse }}
          />
        )
      ) : (
        <>
          {yourMods.length > 0 && (
            <section aria-label="Your Mods" className="flex flex-col gap-4">
              <SectionTitle>Your Mods</SectionTitle>

              <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-6">
                {yourMods.map((entry) => {
                  const recommended = entry.recommendedVersion;
                  return (
                    <Tile
                      key={entry.id}
                      size="small"
                      title={entry.title}
                      creator={entry.creator}
                      picture={entry.picture || LOCAL_MOD_PICTURE}
                      version={entry.version || undefined}
                      labels={listingLabels(entry.listing)}
                      state={entryTileState(entry, gameRunning)}
                      onOpen={() => onOpenListing(entry.openId)}
                      onUpdate={
                        entry.updateWaiting && recommended
                          ? () => onUpdateMod(entry.id, recommended)
                          : undefined
                      }
                      onFavourite={(next) => onToggleFavourite(entry.id, next)}
                    />
                  );
                })}

                <button
                  type="button"
                  onClick={onBrowse}
                  className="flex aspect-video cursor-pointer flex-col items-center justify-center gap-1.5 rounded-2xl border border-line bg-raised/60 text-second transition-colors duration-(--time-state) hover:bg-raised-hover hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
                >
                  <Plus className="size-5" aria-hidden="true" />
                  <span className="headline text-label tracking-label">
                    Browse
                  </span>
                </button>
              </div>
            </section>
          )}

          {(newsPosts.length > 0 || featured !== null) && (
            <div
              className={
                featured !== null
                  ? "grid grid-cols-1 items-start gap-6 lg:grid-cols-2"
                  : "flex flex-col gap-4"
              }
            >
              <section
                aria-label="News"
                className="flex min-w-0 flex-col gap-4"
              >
                <SectionTitle>News</SectionTitle>

                {newsPosts.length === 0 ? (
                  <div className="flex min-h-[120px] items-center justify-center rounded-2xl border border-line bg-card/60 px-4 py-6 text-body text-second">
                    No news yet.
                  </div>
                ) : (
                  <div
                    data-home-news-list=""
                    className="flex max-h-[420px] flex-col gap-3 overflow-y-auto pr-1"
                  >
                    {newsPosts.map((post) => {
                      const pictureSrc = resolvePictureUrl(
                        post.picture ?? undefined,
                      );
                      const showPicture =
                        pictureSrc.length > 0 && !failedNewsPictures[post.id];

                      return (
                        <button
                          key={post.id}
                          type="button"
                          onClick={() => onOpenNews(post.id)}
                          className="flex w-full shrink-0 cursor-pointer flex-col overflow-hidden rounded-2xl border border-line bg-card text-left transition-colors duration-(--time-state) hover:border-second hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring sm:flex-row sm:items-stretch"
                        >
                          <div className="aspect-video w-full shrink-0 overflow-hidden bg-window sm:w-40">
                            {showPicture && (
                              <img
                                src={pictureSrc}
                                alt=""
                                draggable={false}
                                onError={() => markNewsPictureFailed(post.id)}
                                className="size-full object-cover select-none"
                              />
                            )}
                          </div>

                          <div className="flex min-w-0 flex-1 flex-col justify-center gap-1 px-4 py-3">
                            <span className="line-clamp-2 text-body font-semibold text-text">
                              {post.title}
                            </span>
                            <span className="numeral text-small text-second">
                              {formatShortDate(post.date)}
                            </span>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                )}
              </section>

              {featured !== null && (
                <section
                  aria-label="Featured"
                  className="flex min-w-0 flex-col gap-4"
                >
                  <SectionTitle>Featured</SectionTitle>
                  {(() => {
                    const { listing, state, version, onToggle, onUpdate } =
                      buildListingTile(featured);
                    return (
                      <Tile
                        key={listing.id}
                        title={listing.title}
                        creator={creatorLine(listing)}
                        picture={resolvePictureUrl(listing.screenshots[0])}
                        version={version}
                        labels={listingLabels(listing)}
                        state={state}
                        onOpen={() => onOpenListing(listing.id)}
                        onToggle={onToggle}
                        onUpdate={onUpdate}
                        onFavourite={(next) =>
                          onToggleFavourite(listing.id, next)
                        }
                      />
                    );
                  })()}
                </section>
              )}
            </div>
          )}

          {trending.length > 0 && (
            <section aria-label="Trending" className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <SectionTitle>Trending</SectionTitle>

                <div className="flex items-center gap-3">
                  <span className="text-small text-second">7 days</span>
                  <Segmented
                    label="Trending sort"
                    options={TRENDING_SORT_OPTIONS}
                    value={trendingSort}
                    onChange={(id) => {
                      if (isHomeTrendingSort(id)) setTrendingSort(id);
                    }}
                  />
                </div>
              </div>

              <TileGrid>
                {trending.map((item) => {
                  const { listing, state, version, onToggle, onUpdate } =
                    buildListingTile(item);
                  return (
                    <Tile
                      key={listing.id}
                      title={listing.title}
                      creator={creatorLine(listing)}
                      picture={resolvePictureUrl(listing.screenshots[0])}
                      version={version}
                      labels={listingLabels(listing)}
                      state={state}
                      onOpen={() => onOpenListing(listing.id)}
                      onToggle={onToggle}
                      onUpdate={onUpdate}
                      onFavourite={(next) => onToggleFavourite(listing.id, next)}
                    />
                  );
                })}
              </TileGrid>
            </section>
          )}
        </>
      )}
    </div>
  );
}
