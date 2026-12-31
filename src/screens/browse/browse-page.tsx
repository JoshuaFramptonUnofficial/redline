import { countUse } from "@/count-use";
import { useMemo, useState } from "react";
import { CloudOff, LayoutGrid, LayoutList, RefreshCw, Search } from "lucide-react";
import type {
  CatalogueStatus,
  InstallProgressEvent,
  PausedDownloadInfo,
} from "@/bridge/types";
import { creatorLine } from "@/catalogue/creators";
import type { InstalledItem } from "@/catalogue/installed-match";
import { listingLabels } from "@/catalogue/labels";
import { EmptyState, SectionTitle } from "@/parts/blocks";
import {
  Button,
  Chips,
  Segmented,
  Switch,
  TextField,
  type SegmentedOption,
} from "@/parts/controls";
import { Tile, TileGrid, TileList, TileRow, type TileState } from "@/parts/tile";
import {
  resolveInstalledUpdate,
  resolveInstalledVersionMarks,
  resolvePackInstalledState,
} from "@/screens/my-mods/my-mods-logic";
import {
  DEFAULT_BROWSE_FILTERS,
  filterAndSortListings,
  hasActiveFilters,
  type BrowseFilters,
  type BrowseSort,
  type BrowseViewMode,
  type DownloadCountsMap,
} from "./catalogue-logic";
import { resolvePictureUrl } from "./dev-pictures";
import { MOD_KINDS } from "./kinds";

const VIEW_OPTIONS: SegmentedOption[] = [
  { id: "tiles", label: "", icon: LayoutGrid, ariaLabel: "Tiles view" },
  { id: "list", label: "", icon: LayoutList, ariaLabel: "List view" },
];

const SORT_OPTIONS: SegmentedOption[] = [
  { id: "popular", label: "Popular" },
  { id: "downloads", label: "Downloads" },
  { id: "newest", label: "Newest" },
  { id: "updated", label: "Updated" },
];

function isBrowseSort(value: string): value is BrowseSort {
  return (
    value === "popular" ||
    value === "downloads" ||
    value === "newest" ||
    value === "updated"
  );
}

export interface BrowsePageProps {
  catalogueStatus: CatalogueStatus | null;
  gameBuild: number | null;
  favourites: ReadonlySet<string>;
  viewMode: BrowseViewMode;
  onViewModeChange: (mode: BrowseViewMode) => void;
  onToggleFavourite: (modId: string, favourite: boolean) => void;
  onOpenListing: (listingId: string) => void;
  onRetryCatalogue: () => void;
  downloadCounts?: DownloadCountsMap;
  /** What is on this PC, recognised by file hash and keyed by listing id. */
  installedById?: ReadonlyMap<string, InstalledItem>;
  /** Packs installed through Redline (their tiles show as installed). */
  installedPacks?: readonly string[];
  installing?: Readonly<Record<string, InstallProgressEvent>>;
  pausedDownloads?: Readonly<Record<string, PausedDownloadInfo>>;
  gameRunning?: boolean;
  onToggleMod?: (modId: string, enabled: boolean) => void;
  onUpdateMod?: (modId: string, version: string) => void;
  onResumeInstall?: (listingId: string, version?: string | null) => void;
  offlineNotice?: string | null;
  onRefreshCatalogue?: () => void;
  refreshingCatalogue?: boolean;
}

export function BrowsePage({
  catalogueStatus,
  gameBuild,
  favourites,
  viewMode,
  onViewModeChange,
  onToggleFavourite,
  onOpenListing,
  onRetryCatalogue,
  downloadCounts,
  installedById,
  installedPacks,
  installing,
  pausedDownloads,
  gameRunning = false,
  onToggleMod,
  onUpdateMod,
  onResumeInstall,
  offlineNotice = null,
  onRefreshCatalogue,
  refreshingCatalogue = false,
}: BrowsePageProps) {
  const [filters, setFilters] = useState<BrowseFilters>(DEFAULT_BROWSE_FILTERS);

  const listings =
    catalogueStatus !== null && catalogueStatus.state !== "failed"
      ? catalogueStatus.catalogue.listings
      : null;

  const results = useMemo(() => {
    if (!listings) return [];
    return filterAndSortListings(listings, filters, {
      gameBuild,
      favourites,
      downloadCounts,
    });
  }, [listings, filters, gameBuild, favourites, downloadCounts]);

  if (catalogueStatus === null) {
    return <div className="min-h-full" aria-busy="true" />;
  }

  if (catalogueStatus.state === "failed") {
    return (
      <EmptyState
        title="Can't reach the mods list."
        action={{ label: "Retry", onClick: onRetryCatalogue }}
      />
    );
  }

  const filtersActive = hasActiveFilters(filters);

  function handleReset() {
    setFilters(DEFAULT_BROWSE_FILTERS);
  }

  const allListings = listings ?? [];

  function buildTileData(item: (typeof results)[number]) {
    const { listing, availability, favourite } = item;

    if (listing.kind === "pack") {
      const packState = installedById
        ? resolvePackInstalledState(
            listing,
            allListings,
            installedById,
            gameBuild,
            installing,
            installedPacks,
          )
        : null;
      const isInstalled = Boolean(packState?.installed);
      const updateWaiting = Boolean(isInstalled && packState?.updateWaiting);
      const packVersion = isInstalled
        ? packState?.version ||
          availability.recommendedVersion?.version ||
          availability.latestVersion?.version
        : availability.recommendedVersion?.version ??
          availability.latestVersion?.version;

      const state: TileState = {
        installed: isInstalled,
        on: isInstalled ? Boolean(packState?.enabled) : false,
        kind: "pack",
        update: updateWaiting,
        marked: isInstalled ? Boolean(packState?.marked) : availability.marked,
        needsNewerGame: isInstalled
          ? Boolean(packState?.needsNewerGame)
          : availability.needsNewerGame,
        missingParts: isInstalled && (packState?.missingRequiredPartIds.length ?? 0) > 0,
        installing:
          packState?.installingPercent ?? installing?.[listing.id]?.percent ?? null,
        favourite,
        // FIRST-BUILD-SPEC F2 & DESIGN-LANGUAGE §4.3: Browse never shows the green Defender shield.
        scanned: false,
        gameRunning,
      };

      return {
        listing,
        state,
        version: packVersion,
        onToggle:
          isInstalled && onToggleMod
            ? (next: boolean) => onToggleMod(listing.id, next)
            : undefined,
        onUpdate:
          updateWaiting && onUpdateMod
            ? () => onUpdateMod(listing.id, packState?.version || "pack-update")
            : undefined,
      };
    }

    const installed = installedById?.get(listing.id);
    const activeInstall = installing?.[listing.id];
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
      // FIRST-BUILD-SPEC F2 & DESIGN-LANGUAGE §4.3: Browse never shows the green Defender shield.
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
      onToggle:
        installed && onToggleMod
          ? (next: boolean) => onToggleMod(listing.id, next)
          : undefined,
      onUpdate:
        updateStatus.updateWaiting && recommended && onUpdateMod
          ? () => onUpdateMod(listing.id, recommended)
          : undefined,
    };
  }

  return (
    <div className="flex min-h-full gap-6">
      <aside
        aria-label="Filter"
        className="flex w-(--filter-width) shrink-0 flex-col gap-5 border-r border-line pr-6"
      >
        <SectionTitle>Filter</SectionTitle>

        <div className="flex flex-col gap-3">
          <div className="flex items-center justify-between gap-3">
            <span className="text-body text-text">Works on my game</span>
            <Switch
              checked={filters.worksOnMyGame}
              onChange={(worksOnMyGame) =>
                setFilters((prev) => ({ ...prev, worksOnMyGame }))
              }
              label="Works on my game"
            />
          </div>

          <div className="flex items-center justify-between gap-3">
            <span className="text-body text-text">Favourites</span>
            <Switch
              checked={filters.favouritesOnly}
              onChange={(favouritesOnly) =>
                setFilters((prev) => ({ ...prev, favouritesOnly }))
              }
              label="Favourites"
            />
          </div>
        </div>

        <div className="flex flex-col gap-3">
          <div className="flex flex-col items-start gap-1.5">
            <h3 className="headline text-label leading-none tracking-label text-second">
              Kind
            </h3>
            <span
              aria-hidden="true"
              className="block h-(--line-red) w-(--line-section) bg-red"
            />
          </div>

          <Chips
            label="Kind"
            options={MOD_KINDS}
            value={filters.kinds}
            onChange={(kinds) => setFilters((prev) => ({ ...prev, kinds }))}
          />
        </div>

        <div>
          <button
            type="button"
            onClick={handleReset}
            disabled={!filtersActive}
            className="cursor-pointer text-body text-second underline-offset-4 transition-colors duration-(--time-state) hover:text-text hover:underline focus-visible:rounded-sm focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:pointer-events-none disabled:opacity-40"
          >
            Reset
          </button>
        </div>
      </aside>

      <section aria-label="Mods" className="flex min-w-0 flex-1 flex-col gap-5 pb-16">
        <div className="flex flex-wrap items-center gap-3">
          <TextField
            value={filters.search}
            onChange={(search) => {
              if (search && !filters.search) countUse("search");
              setFilters((prev) => ({ ...prev, search }));
            }}
            leadingIcon={Search}
            placeholder="Search mods"
            aria-label="Search mods"
            className="min-w-[200px] flex-1"
          />

          <Segmented
            label="View"
            options={VIEW_OPTIONS}
            value={viewMode}
            onChange={(id) => {
              if (id === "tiles" || id === "list") onViewModeChange(id);
            }}
          />

          <Segmented
            label="Sort"
            options={SORT_OPTIONS}
            value={filters.sort}
            onChange={(id) => {
              if (isBrowseSort(id)) {
                setFilters((prev) => ({ ...prev, sort: id }));
              }
            }}
          />
        </div>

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

        {results.length === 0 ? (
          filtersActive ? (
            <EmptyState
              title="No mods match"
              action={{ label: "Reset filters", onClick: handleReset }}
            />
          ) : (
            <EmptyState title="No mods yet" />
          )
        ) : viewMode === "tiles" ? (
          <TileGrid>
            {results.map((item) => {
              const { listing, state, version, onToggle, onUpdate } =
                buildTileData(item);
              const paused = pausedDownloads?.[listing.id] ?? null;
              return (
                <Tile
                  key={listing.id}
                  title={listing.title}
                  creator={creatorLine(listing)}
                  picture={resolvePictureUrl(listing.screenshots[0])}
                  version={version}
                  labels={listingLabels(listing)}
                  state={state}
                  pausedPercent={paused ? paused.percent : null}
                  onResume={
                    paused && onResumeInstall
                      ? () => onResumeInstall(listing.id, paused.version)
                      : undefined
                  }
                  onOpen={() => onOpenListing(listing.id)}
                  onToggle={onToggle}
                  onUpdate={onUpdate}
                  onFavourite={(next) => onToggleFavourite(listing.id, next)}
                />
              );
            })}
          </TileGrid>
        ) : (
          <TileList>
            {results.map((item) => {
              const { listing, state, version, onToggle, onUpdate } =
                buildTileData(item);
              const paused = pausedDownloads?.[listing.id] ?? null;
              return (
                <TileRow
                  key={listing.id}
                  title={listing.title}
                  creator={creatorLine(listing)}
                  picture={resolvePictureUrl(listing.screenshots[0])}
                  version={version}
                  labels={listingLabels(listing)}
                  state={state}
                  pausedPercent={paused ? paused.percent : null}
                  onResume={
                    paused && onResumeInstall
                      ? () => onResumeInstall(listing.id, paused.version)
                      : undefined
                  }
                  onOpen={() => onOpenListing(listing.id)}
                  onToggle={onToggle}
                  onUpdate={onUpdate}
                  onFavourite={(next) => onToggleFavourite(listing.id, next)}
                />
              );
            })}
          </TileList>
        )}
      </section>
    </div>
  );
}
