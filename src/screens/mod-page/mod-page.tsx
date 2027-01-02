import { countUse } from "@/count-use";
import { isBrokenOn } from "@/catalogue/broken-builds";
import { Fragment, useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Calendar,
  Check,
  ChevronLeft,
  CloudOff,
  Code2,
  Download,
  FileCheck,
  Folder,
  HardDrive,
  Heart,
  ImageOff,
  Layers,
  Link,
  Lock,
  MessageSquare,
  MessageSquarePlus,
  MoreHorizontal,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  ShieldCheck,
  TriangleAlert,
  X,
} from "lucide-react";
import type {
  InstallProgressEvent,
  InstalledModInfo,
  PausedDownloadInfo,
} from "@/bridge/types";
import { creatorJoint, creatorNames } from "@/catalogue/creators";
import { isHiddenPart } from "@/catalogue/hidden-parts";
import { listingLabels } from "@/catalogue/labels";
import type { CatalogueListing, CatalogueVersion } from "@/catalogue/types";
import { copyTextToClipboard } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import {
  DefenderHelp,
  EmptyState,
  isDefenderBlock,
  NoticeBar,
  PictureGallery,
  StatCell,
  type GalleryPicture,
  type GalleryVideo,
} from "@/parts/blocks";
import {
  Button,
  Confirm,
  HoverText,
  IconButton,
  ListingLabelPills,
  Menu,
  ProgressRing,
  Switch,
  Tabs,
  TickBox,
  type MenuItemOption,
  type TabOption,
} from "@/parts/controls";
import {
  kindLabel,
  resolveListingAvailability,
  resolvePictureUrl,
  resolvePictureUrls,
  sortVersionsNewestFirst,
} from "@/screens/browse";
import { modPageLink } from "./mod-link";
import { resolveInstalledVersionMarks } from "@/screens/my-mods/my-mods-logic";
import {
  areAllOptionalPartsSelected,
  clampInstallPercent,
  formatBytes,
  formatCount,
  formatDownloadBytesPair,
  formatInstallStage,
  formatPausedSummary,
  formatShortDate,
  initialOptionalParts,
  selectedPackPartIds,
  toggleAllOptionalParts,
} from "./format";

export type ModAutoUpdateMode = "global" | "always" | "never";
export type ModQueuedReason = "offline" | "staleCatalogue";

export interface ModInstalledState {
  version: string;
  /** Switched on: for a pack, every part that is on this PC is on. */
  on: boolean;
  /** A pack only: at least one part that is on this PC is on (the Disable all button's test). */
  anyOn?: boolean;
  scanned: boolean;
  updateWaiting: boolean;
  gameRunning: boolean;
  marked?: boolean;
  markedLatestVersion?: string | null;
  /** The installed version was pulled from the list as unsafe; the copy on this PC stays. */
  pulledUnsafe?: boolean;
}

/** What stands in place of the page's own parts while its creator edits it. */
export interface ModPageEditor {
  header: ReactNode;
  pictures: ReactNode;
  about: ReactNode;
  /** One version's notes; null keeps the page's own. */
  notes: (version: string) => ReactNode;
  /** More under one line of the version history. */
  version: (version: string) => ReactNode;
  /** Stays at the bottom of the page. */
  bar: ReactNode;
}

export interface ModPageProps {
  listing: CatalogueListing;
  allListings: readonly CatalogueListing[];
  gameBuild: number | null;
  favourite: boolean;
  onBack: () => void;
  onToggleFavourite: (favourite: boolean) => void;
  onOpenListing: (listingId: string) => void;
  downloadCounts?: {
    total: number;
    recent7d: number;
    byVersion?: Record<string, number>;
  };
  reportCount?: number;
  onOpenReports?: () => void;
  onReportBug?: () => void;
  /** Opens the listing's allowlisted source code repository in the browser. */
  onOpenSourceCode?: () => void;
  installed?: ModInstalledState | null;
  installedById?: ReadonlyMap<string, InstalledModInfo>;
  onInstall?: (version: string, selectedPartIds?: string[]) => void;
  onInstallPack?: (selectedPartIds: string[]) => void;
  onToggle?: (on: boolean) => void;
  onEnableAllPack?: () => void;
  onDisableAllPack?: () => void;
  onUpdate?: () => void;
  onRemove?: () => void;
  onOpenFolder?: () => void;
  onOpenTool?: () => void;
  /** Linux: Tools run only on Windows, so a Tool shows "Windows only" in place of Install and Open. */
  windowsOnly?: boolean;
  /** Set when this Redline is too old to install the listing: the version it needs. */
  neededRedline?: string;
  onUpdateRedline?: () => void;
  /** An installed overlay: looks for files that are gone and offers to bring them back. */
  onCheckFiles?: () => void;
  installing?: InstallProgressEvent | null;
  pausedDownload?: PausedDownloadInfo | null;
  installError?: string | null;
  /** The folders for the exception steps, when Windows Defender stopped the install. */
  defenderFolders?: readonly string[];
  /** Set when OpenRH is here but this mod's own part for it is not. */
  onAddOpenRhPart?: () => void;
  defenderNotice?: string | null;
  onPauseInstall?: () => void;
  onResumeInstall?: () => void;
  onCancelInstall?: () => void;
  onRetryInstall?: () => void;
  onDismissNotice?: () => void;
  queuedReason?: ModQueuedReason | null;
  onCancelQueued?: () => void;
  autoUpdateMode?: ModAutoUpdateMode;
  onChangeAutoUpdateMode?: (mode: ModAutoUpdateMode) => void;
  localOnly?: boolean;
  /** An unknown mod's author as its own file writes it (not checked): shown under About. */
  localAuthor?: string;
  /** The About text is the description the mod file carries, not store text: say so. */
  descriptionFromModFile?: boolean;
  /**
   * The default way to play the listing's video: opens the player's browser. Without it the
   * video tile is not shown.
   */
  onOpenVideo?: () => void;
  /** The setting "Play videos in Redline": a press frames the video instead of opening the browser. */
  videoInApp?: boolean;
  /** Gives the checked 11-character id for the frame. */
  loadVideoEmbedId?: () => Promise<string>;
  /** Initial tab to display (defaults to "about"). */
  initialTab?: ModTabId;
  /** Only for the mod's own creator: opens the page for editing. */
  onEdit?: () => void;
  editBusy?: boolean;
  /** Set while the creator edits the page. */
  editor?: ModPageEditor | null;
  /** Something to tell the creator, above the page's parts. */
  creatorNotice?: ReactNode;
  /** The creator's way to send a new version, above the version history. */
  newVersion?: ReactNode;
}

export type ModTabId =
  | "about"
  | "pictures"
  | "patch-notes"
  | "numbers"
  | "versions"
  | "pack";

function isModTabId(value: string): value is ModTabId {
  return (
    value === "about" ||
    value === "pictures" ||
    value === "patch-notes" ||
    value === "numbers" ||
    value === "versions" ||
    value === "pack"
  );
}

const PLAN_FIVE_INSTALL_HOVER = "Installing mods arrives in the next step.";
const CHOOSE_BUILD_HOVER = "Choose your game build first.";
const NEWER_GAME_HOVER = "Made for a newer game build than yours.";
const MARKED_NOT_WORKING_HOVER =
  "The maker says this version does not work on your game.";
const SCANNED_HOVER =
  "Defender found nothing known on this PC; mods are made by players.";
const PULLED_UNSAFE_HOVER = "Pulled as unsafe; cannot be installed.";
const PACK_ONLY_HOVER = "This mod comes with its pack. Install the pack to get it.";
const MARKED_UPDATE_HOVER =
  "Auto-update skipped this version. Install manually below.";

export interface DownloadActionControlsProps {
  installing?: InstallProgressEvent | null;
  pausedDownload?: PausedDownloadInfo | null;
  onPauseInstall?: () => void;
  onResumeInstall?: () => void;
  onCancelInstall?: () => void;
}

/** Pure presentational controls for active downloading and paused download states. */
export function DownloadActionControls({
  installing = null,
  pausedDownload = null,
  onPauseInstall,
  onResumeInstall,
  onCancelInstall,
}: DownloadActionControlsProps) {
  if (installing) {
    const percent = clampInstallPercent(installing.percent);
    const stageLabel = formatInstallStage(installing.stage);
    const bytesPair = formatDownloadBytesPair(
      installing.bytesDone,
      installing.bytesTotal,
    );
    return (
      <div className="inline-flex flex-wrap items-center gap-2">
        <div
          className="inline-flex h-(--button-height) items-center gap-2.5 rounded-full border border-line bg-raised px-3.5 text-body text-text"
          aria-live="polite"
        >
          <ProgressRing
            value={percent}
            size={20}
            label={`${stageLabel} ${percent}%`}
          />
          <span className="headline text-label leading-none tracking-label">
            {stageLabel}
          </span>
          <span className="numeral text-small text-second">
            {bytesPair ? `${percent}% (${bytesPair})` : `${percent}%`}
          </span>
        </div>
        {installing.stage === "downloading" && onPauseInstall && (
          <Button variant="plain" icon={Pause} onClick={onPauseInstall}>
            Pause
          </Button>
        )}
        {onCancelInstall && (
          <IconButton
            icon={X}
            label="Cancel install"
            onClick={onCancelInstall}
          />
        )}
      </div>
    );
  }

  if (!pausedDownload) return null;
  const summary = formatPausedSummary(pausedDownload);
  return (
    <div className="inline-flex flex-wrap items-center gap-2">
      <div
        className="inline-flex h-(--button-height) items-center gap-2 rounded-full border border-line bg-raised px-3.5 text-body text-text"
        role="status"
      >
        <Pause className="size-4 shrink-0 text-second" aria-hidden="true" />
        <span className="numeral text-small text-text">{summary}</span>
      </div>
      {onResumeInstall && (
        <Button variant="primary" icon={Play} onClick={onResumeInstall}>
          Resume
        </Button>
      )}
      {onCancelInstall && (
        <IconButton
          icon={X}
          label="Cancel download"
          onClick={onCancelInstall}
        />
      )}
    </div>
  );
}

export function ModPage({
  listing,
  allListings,
  gameBuild,
  favourite,
  onBack,
  onToggleFavourite,
  onOpenListing,
  downloadCounts,
  reportCount,
  onOpenReports,
  onReportBug,
  onOpenSourceCode,
  installed,
  installedById,
  onInstall,
  onInstallPack,
  onToggle,
  onEnableAllPack,
  onDisableAllPack,
  onUpdate,
  onRemove,
  onOpenFolder,
  onOpenTool,
  windowsOnly = false,
  neededRedline,
  onUpdateRedline,
  onCheckFiles,
  installing = null,
  pausedDownload = null,
  installError = null,
  defenderFolders = [],
  onAddOpenRhPart,
  defenderNotice = null,
  onPauseInstall,
  onResumeInstall,
  onCancelInstall,
  onRetryInstall,
  onDismissNotice,
  queuedReason = null,
  onCancelQueued,
  autoUpdateMode = "global",
  onChangeAutoUpdateMode,
  localOnly = false,
  localAuthor = "",
  descriptionFromModFile = false,
  onOpenVideo,
  videoInApp = false,
  loadVideoEmbedId,
  initialTab = "about",
  onEdit,
  editBusy = false,
  editor = null,
  creatorNotice,
  newVersion,
}: ModPageProps) {
  const [trackedListingId, setTrackedListingId] = useState(listing.id);
  const [activeTab, setActiveTab] = useState<ModTabId>(initialTab);
  const [selectedPicture, setSelectedPicture] = useState(0);
  const [selectedOptional, setSelectedOptional] = useState<Set<string>>(() =>
    initialOptionalParts(listing.parts),
  );
  const [failedPictures, setFailedPictures] = useState<Record<string, true>>({});
  const [confirmRemoveOpen, setConfirmRemoveOpen] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  useEffect(() => {
    if (!linkCopied) return;
    const timer = window.setTimeout(() => setLinkCopied(false), 1800);
    return () => window.clearTimeout(timer);
  }, [linkCopied]);

  if (trackedListingId !== listing.id) {
    setTrackedListingId(listing.id);
    setActiveTab(initialTab);
    setSelectedPicture(0);
    setSelectedOptional(initialOptionalParts(listing.parts));
    setFailedPictures({});
    setConfirmRemoveOpen(false);
  }

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key !== "Escape" || event.defaultPrevented) return;

      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target) {
        const tag = target.tagName;
        if (
          tag === "INPUT" ||
          tag === "TEXTAREA" ||
          tag === "SELECT" ||
          target.isContentEditable
        ) {
          return;
        }
        if (
          target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')
        ) {
          return;
        }
      }

      if (
        document.querySelector(
          '[role="dialog"], [role="alertdialog"], [role="menu"]',
        )
      ) {
        return;
      }

      event.preventDefault();
      onBack();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onBack]);

  const availability = useMemo(
    () => resolveListingAvailability(listing, gameBuild, allListings),
    [listing, gameBuild, allListings],
  );

  const sortedVersions = useMemo(
    () => sortVersionsNewestFirst(listing.versions),
    [listing.versions],
  );

  const installedVersionRecord = useMemo(
    () =>
      installed
        ? listing.versions.find((version) => version.version === installed.version)
        : undefined,
    [installed, listing.versions],
  );

  const displayVersion =
    installedVersionRecord ??
    availability.recommendedVersion ??
    availability.latestVersion ??
    sortedVersions[0] ??
    null;

  const toolVersion =
    installedVersionRecord ??
    availability.latestVersion ??
    sortedVersions[0] ??
    null;
  const hasStartFile = Boolean(
    toolVersion?.startFile && toolVersion.startFile.trim().length > 0,
  );

  const galleryPictures = useMemo<GalleryPicture[]>(
    () =>
      resolvePictureUrls(listing.screenshots).map((src, index) => ({
        src,
        alt: `${listing.title} picture ${index + 1}`,
      })),
    [listing.screenshots, listing.title],
  );

  // The video is the gallery's first tile; a mod found only on this PC never has one.
  const galleryVideo = useMemo<GalleryVideo | undefined>(() => {
    if (!listing.video || !onOpenVideo || localOnly) return undefined;
    return {
      title: listing.video.title,
      thumbnail: resolvePictureUrl(listing.video.thumbnail ?? undefined),
      mode: videoInApp && loadVideoEmbedId ? "inline" : "browser",
      onOpenBrowser: onOpenVideo,
      loadEmbedId: videoInApp ? loadVideoEmbedId : undefined,
    };
  }, [listing.video, onOpenVideo, localOnly, videoInApp, loadVideoEmbedId]);
  const videoOffset = galleryVideo ? 1 : 0;

  const categoryLabel = kindLabel(listing.category, listing.kind);

  const requirements = useMemo(
    () =>
      (listing.dependencies ?? []).flatMap((dependency) => {
        const target = allListings.find((item) => item.id === dependency.listingId);
        // A part of this mod's own, not something else to get.
        if (isHiddenPart(target)) return [];
        const disk = installedById?.get(dependency.listingId);
        return {
          listingId: dependency.listingId,
          title: target?.title ?? dependency.listingId,
          known: Boolean(target),
          required: dependency.required,
          installed: Boolean(disk),
          on: disk?.enabled ?? false,
        };
      }),
    [listing.dependencies, allListings, installedById],
  );

  // A pack-only mod is installed only with its pack: its page says which packs carry it.
  const containingPacks = useMemo(
    () =>
      listing.packOnly
        ? allListings.filter(
            (item) =>
              item.kind === "pack" && item.parts.some((part) => part.modId === listing.id),
          )
        : [],
    [listing.packOnly, listing.id, allListings],
  );

  // Required parts of this installed pack that are not on this PC (optional parts never count).
  const missingRequiredParts = useMemo(() => {
    if (listing.kind !== "pack" || !installed || !installedById) return [];
    const seen = new Set<string>();
    const missing: { modId: string; title: string }[] = [];
    for (const part of listing.parts) {
      if (!part.required || seen.has(part.modId) || installedById.has(part.modId)) continue;
      seen.add(part.modId);
      const partListing = allListings.find((item) => item.id === part.modId);
      missing.push({ modId: part.modId, title: partListing?.title ?? part.modId });
    }
    return missing;
  }, [listing.kind, listing.parts, installed, installedById, allListings]);

  const hasPatchNotes = useMemo(
    () => sortedVersions.some((version) => version.notes.trim().length > 0),
    [sortedVersions],
  );

  // The editor has the pictures on top of the page already.
  const editing = editor !== null;
  const tabs = useMemo<TabOption[]>(() => {
    const items: TabOption[] = [{ id: "about", label: "About" }];

    if (!editing && (!localOnly || galleryPictures.length > 0)) {
      items.push({
        id: "pictures",
        label: "Pictures",
        count: galleryPictures.length > 0 ? galleryPictures.length : undefined,
      });
    }

    if (!localOnly || hasPatchNotes) {
      items.push({
        id: "patch-notes",
        label: "Patch notes",
        count: sortedVersions.length,
      });
    }

    if (!localOnly || downloadCounts !== undefined) {
      items.push({ id: "numbers", label: "Numbers" });
    }

    if (!localOnly) {
      items.push({
        id: "versions",
        label: "Version history",
        count: sortedVersions.length,
      });
    }

    if (listing.kind === "pack") {
      items.push({
        id: "pack",
        label: "In this pack",
        count: listing.parts.length,
      });
    }

    return items;
  }, [
    editing,
    downloadCounts,
    galleryPictures.length,
    hasPatchNotes,
    listing.kind,
    listing.parts.length,
    localOnly,
    sortedVersions.length,
  ]);

  const resolvedActiveTab: ModTabId = tabs.some((tab) => tab.id === activeTab)
    ? activeTab
    : "about";

  const perVersionDownloads = useMemo(() => {
    const byVersion = downloadCounts?.byVersion;
    if (!byVersion) return [];

    const seen = new Set<string>();
    const rows: Array<{ version: string; count: number }> = [];

    for (const version of sortedVersions) {
      if (Object.prototype.hasOwnProperty.call(byVersion, version.version)) {
        seen.add(version.version);
        rows.push({
          version: version.version,
          count: byVersion[version.version],
        });
      }
    }

    for (const [version, count] of Object.entries(byVersion)) {
      if (!seen.has(version)) {
        rows.push({ version, count });
      }
    }

    return rows;
  }, [downloadCounts, sortedVersions]);

  const optionalParts = useMemo(
    () => listing.parts.filter((part) => !part.required),
    [listing.parts],
  );

  const selectableOptionalParts = useMemo(() => {
    if (!installed || !installedById) return optionalParts;
    return optionalParts.filter((part) => !installedById.has(part.modId));
  }, [installed, installedById, optionalParts]);

  const allOptionalSelected = useMemo(() => {
    if (installed && installedById) {
      return (
        selectableOptionalParts.length > 0 &&
        selectableOptionalParts.every((part) => selectedOptional.has(part.modId))
      );
    }
    return areAllOptionalPartsSelected(listing.parts, selectedOptional);
  }, [
    installed,
    installedById,
    listing.parts,
    selectableOptionalParts,
    selectedOptional,
  ]);

  const extraSelectedOptionalIds = useMemo(() => {
    if (!installed || !installedById) return [];
    return selectableOptionalParts
      .filter((part) => selectedOptional.has(part.modId))
      .map((part) => part.modId);
  }, [installed, installedById, selectableOptionalParts, selectedOptional]);

  function toggleOptionalPart(modId: string, checked: boolean) {
    setSelectedOptional((prev) => {
      const next = new Set(prev);
      if (checked) {
        next.add(modId);
      } else {
        next.delete(modId);
      }
      return next;
    });
  }

  function handleSelectAllOptional(selectAll: boolean) {
    if (installed && installedById) {
      setSelectedOptional(
        selectAll
          ? new Set(selectableOptionalParts.map((part) => part.modId))
          : new Set<string>(),
      );
      return;
    }
    setSelectedOptional(toggleAllOptionalParts(listing.parts, selectAll));
  }

  function triggerInstall(version: string) {
    if (listing.kind === "pack") {
      const partIds = selectedPackPartIds(listing.parts, selectedOptional);
      if (onInstallPack) {
        onInstallPack(partIds);
        return;
      }
      onInstall?.(version, partIds);
      return;
    }
    onInstall?.(version);
  }

  function triggerInstallSelectedOptional() {
    if (listing.kind !== "pack") return;
    const effectiveOptional = new Set<string>(selectedOptional);
    if (installedById) {
      for (const part of optionalParts) {
        if (installedById.has(part.modId)) {
          effectiveOptional.add(part.modId);
        }
      }
    }
    const partIds = selectedPackPartIds(listing.parts, effectiveOptional);
    if (onInstallPack) {
      onInstallPack(partIds);
      return;
    }
    const targetVersion =
      availability.recommendedVersion?.version ??
      availability.latestVersion?.version ??
      installed?.version ??
      "";
    onInstall?.(targetVersion, partIds);
  }

  // Installs what is missing and nothing else. The parts already here are not named: the
  // installer accepts a required part left out of a request when its file is on this PC (any
  // version it recognises), so an older installed part is not updated by this button.
  function triggerInstallMissingParts() {
    if (listing.kind !== "pack" || !onInstallPack) return;
    onInstallPack(missingRequiredParts.map((part) => part.modId));
  }

  function markPictureFailed(src: string) {
    setFailedPictures((prev) => (prev[src] ? prev : { ...prev, [src]: true }));
  }

  function renderQueuedPill() {
    if (!queuedReason) return null;
    const label =
      queuedReason === "staleCatalogue"
        ? "Queued until refreshed"
        : "Queued until online";
    return (
      <div className="inline-flex items-center gap-2">
        <div
          className="inline-flex h-(--button-height) items-center gap-2 rounded-full border border-line bg-raised px-3.5 text-body text-text"
          role="status"
        >
          <CloudOff
            className="size-4 shrink-0 text-second"
            aria-hidden="true"
          />
          <span>{label}</span>
        </div>
        {onCancelQueued && (
          <IconButton
            icon={X}
            label="Cancel queued download"
            onClick={onCancelQueued}
          />
        )}
      </div>
    );
  }

  function buildMoreMenuItems(): MenuItemOption[] {
    const items: MenuItemOption[] = [
      { id: "open-folder", label: "Open folder", icon: Folder },
    ];

    if (!localOnly && onChangeAutoUpdateMode) {
      items.push(
        {
          id: "auto-update-global",
          label: "Auto-update: Default",
          icon: autoUpdateMode === "global" ? Check : undefined,
        },
        {
          id: "auto-update-always",
          label: "Auto-update: Always",
          icon: autoUpdateMode === "always" ? Check : undefined,
        },
        {
          id: "auto-update-never",
          label: "Auto-update: Off",
          icon: autoUpdateMode === "never" ? Check : undefined,
        },
      );
    }

    if (onCheckFiles) items.push({ id: "check-files", label: "Check files", icon: FileCheck });
    items.push({ id: "remove", label: "Remove", danger: true });
    return items;
  }

  function handleMoreSelect(id: string) {
    if (id === "open-folder") onOpenFolder?.();
    if (id === "check-files") onCheckFiles?.();
    if (id === "auto-update-global") onChangeAutoUpdateMode?.("global");
    if (id === "auto-update-always") onChangeAutoUpdateMode?.("always");
    if (id === "auto-update-never") onChangeAutoUpdateMode?.("never");
    if (id === "remove" && onRemove) setConfirmRemoveOpen(true);
  }

  const canInstallPrimary = Boolean(
    listing.kind === "pack" ? (onInstallPack ?? onInstall) : onInstall,
  );

  function renderNeedsRedline() {
    return (
      <HoverText text={`This needs Redline ${neededRedline} or newer.`}>
        <span>
          <Button variant="plain" icon={RefreshCw} onClick={onUpdateRedline}>
            Update Redline
          </Button>
        </span>
      </HoverText>
    );
  }

  function renderPrimaryAction() {
    if (windowsOnly && listing.kind === "tool") {
      return (
        <Button variant="plain" icon={Lock} disabled>
          Windows only
        </Button>
      );
    }

    if (installing) {
      return (
        <DownloadActionControls
          installing={installing}
          onPauseInstall={onPauseInstall}
          onCancelInstall={onCancelInstall}
        />
      );
    }

    function renderPausedControls() {
      if (!pausedDownload) return null;
      return (
        <DownloadActionControls
          pausedDownload={pausedDownload}
          onResumeInstall={onResumeInstall}
          onCancelInstall={onCancelInstall}
        />
      );
    }

    if (installed) {
      const enableAllHandler =
        onEnableAllPack ?? (onToggle ? () => onToggle(true) : undefined);
      const disableAllHandler =
        onDisableAllPack ?? (onToggle ? () => onToggle(false) : undefined);

      return (
        <>
          {pausedDownload
            ? renderPausedControls()
            : queuedReason
              ? renderQueuedPill()
              : installed.updateWaiting &&
                !listing.packOnly &&
                (neededRedline ? (
                  renderNeedsRedline()
                ) : (
                  <Button
                    variant="primary"
                    icon={RefreshCw}
                    onClick={onUpdate}
                    disabled={!onUpdate}
                  >
                    Update
                  </Button>
                ))}

          {listing.kind === "pack" ? (
            <>
              {/* Each acts on the parts that are on this PC; one with nothing to do is dimmed. */}
              <Button
                variant="plain"
                onClick={enableAllHandler}
                disabled={!enableAllHandler || installed.on}
              >
                Enable all
              </Button>
              <Button
                variant="plain"
                onClick={disableAllHandler}
                disabled={!disableAllHandler || !(installed.anyOn ?? installed.on)}
              >
                Disable all
              </Button>
            </>
          ) : listing.kind === "tool" ? (
            hasStartFile && (
              <Button
                variant={installed.updateWaiting ? "plain" : "primary"}
                onClick={onOpenTool}
                disabled={!onOpenTool}
              >
                Open
              </Button>
            )
          ) : installed.gameRunning ? (
            <HoverText text="Close the game first">
              <span
                className="inline-flex size-(--icon-button-size) items-center justify-center rounded-full border border-line bg-raised text-second"
                aria-label="Close the game first"
              >
                <Lock className="size-4" aria-hidden="true" />
              </span>
            </HoverText>
          ) : (
            <Switch
              checked={installed.on}
              onChange={(next) => onToggle?.(next)}
              label={listing.title}
              disabled={!onToggle}
            />
          )}

          <Menu
            trigger={<IconButton icon={MoreHorizontal} label="More" />}
            items={buildMoreMenuItems()}
            onSelect={handleMoreSelect}
          />
        </>
      );
    }

    if (pausedDownload) {
      return renderPausedControls();
    }

    if (queuedReason) {
      return renderQueuedPill();
    }

    // A pack-only mod is never installed on its own, from any button on this page.
    if (listing.packOnly) {
      return (
        <HoverText text={PACK_ONLY_HOVER}>
          <span>
            <Button variant="plain" icon={Lock} disabled>
              Part of a pack
            </Button>
          </span>
        </HoverText>
      );
    }

    if (neededRedline) return renderNeedsRedline();

    if (gameBuild === null) {
      return (
        <HoverText text={CHOOSE_BUILD_HOVER}>
          <span>
            <Button variant="plain" icon={Lock} disabled>
              Install
            </Button>
          </span>
        </HoverText>
      );
    }

    if (availability.needsNewerGame) {
      return (
        <HoverText text={NEWER_GAME_HOVER}>
          <span>
            <Button variant="plain" icon={Lock} disabled>
              {availability.requiredBuild
                ? `Needs game ${availability.requiredBuild}`
                : "Needs newer game"}
            </Button>
          </span>
        </HoverText>
      );
    }

    if (availability.marked) {
      return (
        <HoverText text={MARKED_NOT_WORKING_HOVER}>
          <span>
            <Button variant="plain" icon={TriangleAlert} disabled>
              Not working
            </Button>
          </span>
        </HoverText>
      );
    }

    if (availability.recommendedVersion) {
      const recommended = availability.recommendedVersion;
      const installLabel =
        availability.latestIsMarked || availability.latestNeedsNewerGame
          ? `Install ${recommended.version}`
          : "Install";

      if (canInstallPrimary) {
        return (
          <Button
            variant="primary"
            icon={Download}
            onClick={() => triggerInstall(recommended.version)}
          >
            {installLabel}
          </Button>
        );
      }

      return (
        <HoverText text={PLAN_FIVE_INSTALL_HOVER}>
          <span>
            <Button variant="primary" icon={Download} disabled>
              {installLabel}
            </Button>
          </span>
        </HoverText>
      );
    }

    return null;
  }

  function renderVersionInstallButton(version: CatalogueVersion) {
    if (installed?.version === version.version) {
      return <span className="text-small text-second">Installed</span>;
    }

    // An older version of a pack-only mod comes back only through its pack.
    if (listing.packOnly || neededRedline) return null;

    if (installing) {
      return (
        <Button variant="plain" icon={Download} disabled>
          Install
        </Button>
      );
    }

    if (gameBuild === null) {
      return (
        <HoverText text={CHOOSE_BUILD_HOVER}>
          <span>
            <Button variant="plain" icon={Lock} disabled>
              Install
            </Button>
          </span>
        </HoverText>
      );
    }

    if (onInstall) {
      return (
        <Button
          variant="plain"
          icon={Download}
          onClick={() => triggerInstall(version.version)}
        >
          Install
        </Button>
      );
    }

    return (
      <HoverText text={PLAN_FIVE_INSTALL_HOVER}>
        <span>
          <Button variant="plain" icon={Download} disabled>
            Install
          </Button>
        </span>
      </HoverText>
    );
  }

  const headerVersion =
    installed?.version.trim() || displayVersion?.version || "";
  const headerDate = installed
    ? (installedVersionRecord?.date ?? "")
    : (displayVersion?.date ?? "");

  const showStatusRow =
    Boolean(installed?.scanned) ||
    Boolean(installed?.marked) ||
    downloadCounts !== undefined ||
    reportCount !== undefined;

  const showLatestNote =
    !installed &&
    !installing &&
    availability.recommendedVersion !== null &&
    availability.latestVersion !== null &&
    (availability.latestNeedsNewerGame || availability.latestIsMarked);

  const installedMarkedLatestVersion =
    installed && !installing
      ? (installed.markedLatestVersion ??
          (availability.latestIsMarked &&
          availability.latestVersion &&
          availability.latestVersion.version !== installed.version
            ? availability.latestVersion.version
            : null))
      : null;

  const pageLink = localOnly ? null : modPageLink(listing);
  const creators = creatorNames(listing);
  const showPictureGallery = !localOnly || galleryPictures.length > 0 || Boolean(galleryVideo);

  return (
    <div className="mx-auto flex w-full max-w-[960px] flex-col gap-6 pt-3 pb-16">
      <header className="rounded-2xl border border-line bg-card p-5">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="flex min-w-0 flex-1 items-start gap-3">
            <IconButton
              icon={ChevronLeft}
              label="Back"
              onClick={onBack}
              className="mt-0.5 shrink-0"
            />

            {editor ? (
              <>
                <h1 className="sr-only">Edit {listing.title}</h1>
                {editor.header}
              </>
            ) : (
              <div className="flex min-w-0 flex-1 flex-col gap-2">
                <div className="flex flex-wrap items-center gap-2.5">
                  <h1 className="headline text-[32px] leading-none text-text md:text-page-title">
                    {listing.title}
                  </h1>
                  <ListingLabelPills labels={listingLabels(listing)} />
                </div>

                <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-body text-second">
                  <span>
                    {creators.map((name, index) => (
                      <Fragment key={name}>
                        {creatorJoint(index, creators.length)}
                        <strong className="font-semibold text-text">{name}</strong>
                      </Fragment>
                    ))}
                  </span>
                  {headerVersion && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="numeral">{headerVersion}</span>
                    </>
                  )}
                  {headerDate.trim().length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="numeral">
                        {formatShortDate(headerDate)}
                      </span>
                    </>
                  )}
                  {localOnly && displayVersion && displayVersion.sizeBytes > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="numeral">
                        {formatBytes(displayVersion.sizeBytes)}
                      </span>
                    </>
                  )}
                  <span aria-hidden="true">·</span>
                  <span>{categoryLabel}</span>
                </div>

                {showStatusRow && (
                  <div className="flex flex-wrap items-center gap-4 text-body text-second">
                    {installed?.scanned && (
                      <HoverText text={SCANNED_HOVER}>
                        <span
                          className="inline-flex items-center text-green"
                          aria-label="Scanned"
                        >
                          <ShieldCheck className="size-4" aria-hidden="true" />
                        </span>
                      </HoverText>
                    )}

                    {installed?.marked && (
                      <HoverText text={MARKED_NOT_WORKING_HOVER}>
                        <span
                          className="inline-flex items-center gap-1.5 text-small text-amber"
                          aria-label="Not working"
                        >
                          <TriangleAlert className="size-4" aria-hidden="true" />
                          <span>Not working</span>
                        </span>
                      </HoverText>
                    )}

                    {downloadCounts !== undefined && (
                      <span className="inline-flex items-center gap-1.5 numeral">
                        <Download className="size-4" aria-hidden="true" />
                        <span>{formatCount(downloadCounts.total)}</span>
                      </span>
                    )}

                    {reportCount !== undefined &&
                      (onOpenReports ? (
                        <HoverText text="View bug reports">
                          <button
                            type="button"
                            onClick={onOpenReports}
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-1 py-0.5 text-second transition-colors duration-(--time-state) hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text numeral"
                          >
                            <MessageSquare className="size-4" aria-hidden="true" />
                            <span>{formatCount(reportCount)}</span>
                          </button>
                        </HoverText>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 numeral">
                          <MessageSquare className="size-4" aria-hidden="true" />
                          <span>{formatCount(reportCount)}</span>
                        </span>
                      ))}
                  </div>
                )}
              </div>
            )}
          </div>

          {editor ? null : (
            <div className="flex shrink-0 flex-col items-end gap-2">
              <div className="flex flex-wrap items-center justify-end gap-2">
                {listing.sourceUrl && !localOnly && (
                  <HoverText text={listing.sourceUrl}>
                    <span>
                      <Button
                        variant="plain"
                        icon={Code2}
                        onClick={onOpenSourceCode}
                        disabled={!onOpenSourceCode}
                      >
                        Source code
                      </Button>
                    </span>
                  </HoverText>
                )}
                {onEdit && (
                  <Button variant="plain" icon={Pencil} onClick={onEdit} disabled={editBusy}>
                    {editBusy ? "Opening…" : "Edit"}
                  </Button>
                )}
                {pageLink && (
                  <IconButton
                    icon={linkCopied ? Check : Link}
                    label={linkCopied ? "Copied" : "Copy link"}
                    onClick={() => {
                      countUse("copy_link");
                      void copyTextToClipboard(pageLink).then(setLinkCopied);
                    }}
                  />
                )}
                {onReportBug && !localOnly && (
                  <IconButton
                    icon={MessageSquarePlus}
                    label="Report a bug or suggest something"
                    onClick={onReportBug}
                  />
                )}
                <IconButton
                  icon={Heart}
                  label={favourite ? "Favourited" : "Favourite"}
                  active={favourite}
                  onClick={() => onToggleFavourite(!favourite)}
                  className={favourite ? "[&_svg]:fill-current" : undefined}
                />
                {renderPrimaryAction()}
              </div>

              {showLatestNote && availability.latestVersion && (
                <div
                  className={cn(
                    "inline-flex items-center gap-1.5 text-small",
                    availability.latestNeedsNewerGame
                      ? "text-second"
                      : "text-amber",
                  )}
                >
                  {availability.latestNeedsNewerGame ? (
                    <>
                      <Lock className="size-3.5 shrink-0" aria-hidden="true" />
                      <span className="numeral">
                        Latest {availability.latestVersion.version} needs game{" "}
                        {availability.latestVersion.gameBuild}
                      </span>
                    </>
                  ) : (
                    <>
                      <TriangleAlert
                        className="size-3.5 shrink-0"
                        aria-hidden="true"
                      />
                      <span className="numeral">
                        {availability.latestVersion.version} marked not working
                      </span>
                    </>
                  )}
                </div>
              )}

              {installedMarkedLatestVersion && (
                <HoverText text={MARKED_UPDATE_HOVER}>
                  <div className="inline-flex items-center gap-1.5 text-small text-amber">
                    <TriangleAlert
                      className="size-3.5 shrink-0"
                      aria-hidden="true"
                    />
                    <span className="numeral">
                      {installedMarkedLatestVersion} marked not working
                    </span>
                  </div>
                </HoverText>
              )}
            </div>
          )}
        </div>

        {(installError ||
          defenderNotice ||
          missingRequiredParts.length > 0 ||
          onAddOpenRhPart ||
          installed?.pulledUnsafe) && (
          <div className="mt-4 flex flex-col gap-2">
            {installError && (
              <NoticeBar
                detail={
                  isDefenderBlock(installError) ? (
                    <DefenderHelp folders={defenderFolders} />
                  ) : undefined
                }
                action={
                  onRetryInstall
                    ? {
                        label: "Retry",
                        onClick: onRetryInstall,
                        disabled: Boolean(installing),
                      }
                    : undefined
                }
              >
                {installError}
              </NoticeBar>
            )}

            {missingRequiredParts.length > 0 && (
              <NoticeBar
                detail={missingRequiredParts.map((part) => part.title).join(", ")}
                action={
                  onInstallPack
                    ? {
                        label: "Install missing parts",
                        onClick: triggerInstallMissingParts,
                        disabled:
                          Boolean(installing) ||
                          Boolean(queuedReason) ||
                          gameBuild === null,
                      }
                    : undefined
                }
              >
                Missing parts of this mod
              </NoticeBar>
            )}

            {onAddOpenRhPart && !installing && !queuedReason && (
              <NoticeBar action={{ label: "Add", onClick: onAddOpenRhPart }}>
                This mod&rsquo;s OpenRH features aren&rsquo;t installed.
              </NoticeBar>
            )}

            {installed?.pulledUnsafe && (
              <NoticeBar
                action={
                  installed.updateWaiting && onUpdate
                    ? { label: "Update", onClick: onUpdate, disabled: Boolean(installing) }
                    : undefined
                }
              >
                This version was pulled as unsafe. Update or remove it.
              </NoticeBar>
            )}

            {defenderNotice && (
              <NoticeBar
                tone="plain"
                role="status"
                trailing={
                  onDismissNotice ? (
                    <IconButton icon={X} label="Dismiss" onClick={onDismissNotice} />
                  ) : undefined
                }
              >
                {defenderNotice}
              </NoticeBar>
            )}
          </div>
        )}
      </header>

      {creatorNotice}

      {editor
        ? editor.pictures
        : showPictureGallery && (
            <PictureGallery
              pictures={galleryPictures}
              video={galleryVideo}
              selected={selectedPicture}
              onSelect={setSelectedPicture}
              className="w-full"
            />
          )}

      <section className="flex flex-col gap-6 rounded-2xl border border-line bg-card p-6">
        <Tabs
          label="Mod sections"
          tabs={tabs}
          value={resolvedActiveTab}
          onChange={(id) => {
            if (isModTabId(id)) setActiveTab(id);
          }}
        />

        <div key={resolvedActiveTab} role="tabpanel" className="motion-panel-in">
          {resolvedActiveTab === "about" && editor?.about}
          {resolvedActiveTab === "about" && !editor && (
            <div className="flex max-w-[720px] flex-col gap-6">
              <div className="flex flex-col gap-2">
                <p className="whitespace-pre-line text-body leading-[21px] text-text">
                  {listing.description}
                </p>
                {localOnly && descriptionFromModFile && (
                  <p className="text-small text-second">From the mod file</p>
                )}
              </div>

              {requirements.length > 0 && (
                <div className="flex flex-col gap-3 border-t border-line pt-4">
                  <h3 className="text-small text-second">Needs</h3>
                  <ul className="flex flex-col gap-2">
                    {requirements.map((item) => (
                      <li
                        key={item.listingId}
                        className="flex flex-wrap items-center justify-between gap-3"
                      >
                        <span className="flex min-w-0 items-center gap-2">
                          {item.known ? (
                            <button
                              type="button"
                              onClick={() => onOpenListing(item.listingId)}
                              className="min-w-0 cursor-pointer truncate text-left text-body text-text underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
                            >
                              {item.title}
                            </button>
                          ) : (
                            <span className="min-w-0 truncate text-body text-text">{item.title}</span>
                          )}
                          <span className="shrink-0 text-small text-second">
                            {item.required ? "Required" : "Recommended"}
                          </span>
                        </span>
                        <span className="shrink-0 text-small text-second">
                          {item.installed ? (item.on ? "Installed and on" : "Installed, off") : "Not installed"}
                        </span>
                      </li>
                    ))}
                  </ul>
                  {requirements.some((item) => item.required && !item.installed) &&
                    !installed && (
                      <p className="text-small text-second">
                        Redline asks before it installs and turns on what this needs.
                      </p>
                    )}
                </div>
              )}

              {containingPacks.length > 0 && (
                <div className="flex flex-col gap-3 border-t border-line pt-4">
                  <h3 className="text-small text-second">Comes with</h3>
                  <ul className="flex flex-col gap-2">
                    {containingPacks.map((pack) => (
                      <li key={pack.id}>
                        <button
                          type="button"
                          onClick={() => onOpenListing(pack.id)}
                          className="min-w-0 cursor-pointer truncate text-left text-body text-text underline-offset-2 hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
                        >
                          {pack.title}
                        </button>
                      </li>
                    ))}
                  </ul>
                  {!installed && (
                    <p className="text-small text-second">
                      Install the pack to get this mod.
                    </p>
                  )}
                </div>
              )}

              {(localOnly ||
                listing.coOwners.length > 0 ||
                listing.license ||
                listing.donationLink) && (
                <dl className="flex flex-col gap-3 border-t border-line pt-4">
                  {localOnly && (
                    <>
                      <div className="flex flex-col gap-0.5">
                        <dt className="text-small text-second">Mod ID</dt>
                        <dd className="numeral text-body text-text select-text">
                          {listing.id}
                        </dd>
                      </div>
                      {localAuthor.trim().length > 0 && (
                        <div className="flex flex-col gap-0.5">
                          <dt className="text-small text-second">Author (from the file)</dt>
                          <dd className="text-body text-text select-text">{localAuthor}</dd>
                        </div>
                      )}
                      {headerVersion && (
                        <div className="flex flex-col gap-0.5">
                          <dt className="text-small text-second">Version</dt>
                          <dd className="numeral text-body text-text">
                            {headerVersion}
                          </dd>
                        </div>
                      )}
                      {displayVersion && displayVersion.sizeBytes > 0 && (
                        <div className="flex flex-col gap-0.5">
                          <dt className="text-small text-second">File size</dt>
                          <dd className="numeral text-body text-text">
                            {formatBytes(displayVersion.sizeBytes)}
                          </dd>
                        </div>
                      )}
                    </>
                  )}

                  {listing.coOwners.length > 0 && (
                    <div className="flex flex-col gap-0.5">
                      <dt className="text-small text-second">Co-owners</dt>
                      <dd className="whitespace-pre-line text-body text-text">
                        {listing.coOwners.join(", ")}
                      </dd>
                    </div>
                  )}

                  {listing.license && (
                    <div className="flex flex-col gap-0.5">
                      <dt className="text-small text-second">License</dt>
                      <dd className="whitespace-pre-line text-body text-text select-text">
                        {listing.license}
                      </dd>
                    </div>
                  )}

                  {listing.donationLink && (
                    <div className="flex flex-col gap-0.5">
                      <dt className="text-small text-second">Support</dt>
                      <dd className="break-all whitespace-pre-line text-body text-text select-text">
                        {listing.donationLink}
                      </dd>
                    </div>
                  )}
                </dl>
              )}
            </div>
          )}

          {resolvedActiveTab === "pictures" &&
          (galleryPictures.length === 0 ? (
            <EmptyState title="No pictures" />
          ) : (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
              {galleryPictures.map((picture, index) => {
                const isSelected = index + videoOffset === selectedPicture;
                const failed = Boolean(failedPictures[picture.src]);
                return (
                  <button
                    key={`${picture.src}-${index}`}
                    type="button"
                    aria-label={picture.alt}
                    aria-pressed={isSelected}
                    onClick={() => setSelectedPicture(index + videoOffset)}
                    className={cn(
                      "relative aspect-video w-full cursor-pointer overflow-hidden rounded-2xl border bg-window transition-colors duration-(--time-state) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
                      isSelected
                        ? "border-text ring-1 ring-inset ring-text"
                        : "border-line hover:border-second",
                    )}
                  >
                    {failed ? (
                      <span className="flex size-full flex-col items-center justify-center gap-2 bg-raised/50 text-second">
                        <ImageOff className="size-5" aria-hidden="true" />
                        <span className="text-small">No picture</span>
                      </span>
                    ) : (
                      <img
                        src={picture.src}
                        alt={picture.alt}
                        draggable={false}
                        onError={() => markPictureFailed(picture.src)}
                        className="size-full object-cover select-none"
                      />
                    )}
                  </button>
                );
              })}
            </div>
          ))}

        {resolvedActiveTab === "patch-notes" &&
          (sortedVersions.length === 0 ? (
            <EmptyState title="No patch notes" />
          ) : (
            <div className="flex max-w-[720px] flex-col gap-4">
              {sortedVersions.map((version) => {
                const isMarked =
                  gameBuild !== null && isBrokenOn(version, gameBuild);
                return (
                  <article
                    key={version.version}
                    className="flex flex-col gap-2 rounded-lg border border-line bg-raised/40 p-4"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="numeral text-name font-semibold text-text">
                          {version.version}
                        </span>
                        <span
                          aria-hidden="true"
                          className="text-small text-second"
                        >
                          ·
                        </span>
                        <span className="numeral text-small text-second">
                          {formatShortDate(version.date)}
                        </span>
                        <span
                          aria-hidden="true"
                          className="text-small text-second"
                        >
                          ·
                        </span>
                        <span className="numeral text-small text-second">
                          Build {version.gameBuild}
                        </span>
                      </div>

                      {version.pulled === "unsafe" ? (
                        <HoverText text={PULLED_UNSAFE_HOVER}>
                          <span className="inline-flex items-center gap-1.5 text-small text-amber">
                            <TriangleAlert
                              className="size-4"
                              aria-hidden="true"
                            />
                            <span>Pulled</span>
                          </span>
                        </HoverText>
                      ) : version.pulled === "removed" ? (
                        <span className="text-small text-second">Removed</span>
                      ) : isMarked ? (
                        <HoverText text={MARKED_NOT_WORKING_HOVER}>
                          <span className="inline-flex items-center gap-1.5 text-small text-amber">
                            <TriangleAlert
                              className="size-4"
                              aria-hidden="true"
                            />
                            <span>Not working</span>
                          </span>
                        </HoverText>
                      ) : null}
                    </div>

                    {editor?.notes(version.version) ?? (
                      <p className="whitespace-pre-line text-body leading-[21px] text-text">
                        {version.notes.trim().length > 0 ? (
                          version.notes
                        ) : (
                          <span className="text-second">No notes</span>
                        )}
                      </p>
                    )}
                  </article>
                );
              })}
            </div>
          ))}

        {resolvedActiveTab === "numbers" && (
          <div className="flex flex-col gap-6">
            <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
              <StatCell
                icon={Download}
                value={
                  downloadCounts ? formatCount(downloadCounts.total) : "—"
                }
                unit="Downloads"
              />
              <StatCell
                icon={Calendar}
                value={
                  displayVersion ? formatShortDate(displayVersion.date) : "—"
                }
                unit="Last updated"
              />
              <StatCell
                icon={HardDrive}
                value={
                  displayVersion ? formatBytes(displayVersion.sizeBytes) : "—"
                }
                unit="File size"
              />
              <StatCell
                icon={Layers}
                value={displayVersion ? String(displayVersion.gameBuild) : "—"}
                unit="Game build"
              />
            </div>

            {perVersionDownloads.length > 0 && (
              <div className="flex max-w-[720px] flex-col gap-2">
                <h2 className="headline text-label tracking-label text-second">
                  By version
                </h2>
                <div className="flex flex-col gap-2">
                  {perVersionDownloads.map((row) => (
                    <div
                      key={row.version}
                      className="flex items-center justify-between gap-4 rounded-lg border border-line bg-raised/40 px-4 py-2.5"
                    >
                      <span className="numeral text-body text-text">
                        {row.version}
                      </span>
                      <span className="numeral text-body text-second">
                        {formatCount(row.count)}
                      </span>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {resolvedActiveTab === "versions" && newVersion}
        {resolvedActiveTab === "versions" &&
          (sortedVersions.length === 0 ? (
            <EmptyState title="No versions" />
          ) : (
            <div className="flex flex-col gap-2">
              {sortedVersions.map((version) => {
                const isTooNew =
                  gameBuild !== null && version.gameBuild > gameBuild;
                const isMarked =
                  gameBuild !== null && isBrokenOn(version, gameBuild);

                return (
                  <div
                    key={version.version}
                    className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-line bg-raised/40 px-4 py-3"
                  >
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="numeral text-name font-medium text-text">
                        {version.version}
                      </span>
                      <span className="numeral text-small text-second">
                        {formatShortDate(version.date)}
                      </span>
                      <span
                        aria-hidden="true"
                        className="text-small text-second"
                      >
                        ·
                      </span>
                      <span className="numeral text-small text-second">
                        Build {version.gameBuild}
                      </span>
                      <span
                        aria-hidden="true"
                        className="text-small text-second"
                      >
                        ·
                      </span>
                      <span className="numeral text-small text-second">
                        {formatBytes(version.sizeBytes)}
                      </span>
                    </div>

                    <div className="flex items-center gap-3">
                      {version.pulled === "unsafe" ? (
                        <HoverText text={PULLED_UNSAFE_HOVER}>
                          <span className="inline-flex items-center gap-1.5 text-small text-amber">
                            <TriangleAlert
                              className="size-4"
                              aria-hidden="true"
                            />
                            <span>Pulled</span>
                          </span>
                        </HoverText>
                      ) : version.pulled === "removed" ? (
                        <span className="text-small text-second">Removed</span>
                      ) : isTooNew ? (
                        <HoverText text={NEWER_GAME_HOVER}>
                          <span className="inline-flex items-center gap-1.5 numeral text-small text-second">
                            <Lock className="size-4" aria-hidden="true" />
                            <span>Needs game {version.gameBuild}</span>
                          </span>
                        </HoverText>
                      ) : isMarked ? (
                        <>
                          <HoverText text={MARKED_NOT_WORKING_HOVER}>
                            <span
                              className="inline-flex items-center text-amber"
                              aria-label="Not working"
                            >
                              <TriangleAlert
                                className="size-4"
                                aria-hidden="true"
                              />
                            </span>
                          </HoverText>
                          {renderVersionInstallButton(version)}
                        </>
                      ) : (
                        renderVersionInstallButton(version)
                      )}
                    </div>
                    {editor?.version(version.version)}
                  </div>
                );
              })}
            </div>
          ))}

        {resolvedActiveTab === "pack" &&
          listing.kind === "pack" &&
          (listing.parts.length === 0 ? (
            <EmptyState title="No parts" />
          ) : (
            <div className="flex flex-col gap-3">
              {(selectableOptionalParts.length > 0 ||
                extraSelectedOptionalIds.length > 0) && (
                <div className="flex flex-wrap items-center justify-between gap-3">
                  {selectableOptionalParts.length > 0 ? (
                    <TickBox
                      checked={allOptionalSelected}
                      onChange={handleSelectAllOptional}
                      label="Select all"
                    />
                  ) : (
                    <span />
                  )}

                  {installed &&
                    extraSelectedOptionalIds.length > 0 &&
                    canInstallPrimary && (
                      <Button
                        variant="primary"
                        icon={Download}
                        onClick={triggerInstallSelectedOptional}
                        disabled={Boolean(installing) || gameBuild === null}
                      >
                        Install selected
                      </Button>
                    )}
                </div>
              )}

              <div className="flex flex-col gap-2">
                {listing.parts.map((part) => {
                  const partListing = allListings.find(
                    (item) => item.id === part.modId,
                  );
                  const partAvailability = partListing
                    ? resolveListingAvailability(
                        partListing,
                        gameBuild,
                        allListings,
                      )
                    : null;
                  const partInstalled = installedById?.get(part.modId);
                  const partMarks = partInstalled
                    ? resolveInstalledVersionMarks(
                        partInstalled.version,
                        partListing ?? null,
                        gameBuild,
                      )
                    : null;
                  const partTitle = partListing?.title ?? part.modId;
                  const partCreator = partListing?.creator?.trim() ?? "";
                  const showPartCreator =
                    partCreator.length > 0 &&
                    partCreator.toLowerCase() !==
                      listing.creator.trim().toLowerCase();
                  const partVersionLabel = partInstalled
                    ? partInstalled.version.trim() ||
                      partAvailability?.recommendedVersion?.version ||
                      partAvailability?.latestVersion?.version ||
                      ""
                    : (partAvailability?.recommendedVersion?.version ??
                        partAvailability?.latestVersion?.version ??
                        "");
                  const lockedTick =
                    part.required || Boolean(installed && partInstalled);
                  const checked =
                    lockedTick || selectedOptional.has(part.modId);

                  return (
                    <div
                      key={part.modId}
                      className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-line bg-raised/40 px-4 py-3"
                    >
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
                        <TickBox
                          checked={checked}
                          disabled={lockedTick}
                          label={partTitle}
                          onChange={(next) =>
                            toggleOptionalPart(part.modId, next)
                          }
                        />
                        {showPartCreator && (
                          <span className="text-small text-second">
                            by {partCreator}
                          </span>
                        )}
                        <span className="text-small text-second">
                          {part.required ? "Required" : "Optional"}
                        </span>
                        {installed && part.required && !partInstalled && (
                          <span className="text-small text-amber">Missing</span>
                        )}
                      </div>

                      <div className="flex items-center gap-3">
                        {partInstalled && (
                          <span
                            className={cn(
                              "text-small",
                              partInstalled.enabled
                                ? "text-text"
                                : "text-second",
                            )}
                          >
                            {partInstalled.enabled ? "On" : "Off"}
                          </span>
                        )}

                        {partVersionLabel && (
                          <span className="numeral text-small text-second">
                            {partVersionLabel}
                          </span>
                        )}

                        {partInstalled?.scanned && (
                          <HoverText text={SCANNED_HOVER}>
                            <span
                              className="inline-flex items-center text-green"
                              aria-label="Scanned"
                            >
                              <ShieldCheck
                                className="size-4"
                                aria-hidden="true"
                              />
                            </span>
                          </HoverText>
                        )}

                        {partInstalled ? (
                          partMarks?.needsNewerGame ? (
                            <HoverText text={NEWER_GAME_HOVER}>
                              <span
                                className="inline-flex items-center text-second"
                                aria-label="Needs newer game"
                              >
                                <Lock className="size-4" aria-hidden="true" />
                              </span>
                            </HoverText>
                          ) : partMarks?.marked ? (
                            <HoverText text={MARKED_NOT_WORKING_HOVER}>
                              <span
                                className="inline-flex items-center text-amber"
                                aria-label="Not working"
                              >
                                <TriangleAlert
                                  className="size-4"
                                  aria-hidden="true"
                                />
                              </span>
                            </HoverText>
                          ) : null
                        ) : partAvailability?.needsNewerGame ? (
                          <HoverText text={NEWER_GAME_HOVER}>
                            <span
                              className="inline-flex items-center text-second"
                              aria-label="Needs newer game"
                            >
                              <Lock className="size-4" aria-hidden="true" />
                            </span>
                          </HoverText>
                        ) : partAvailability?.marked ? (
                          <HoverText text={MARKED_NOT_WORKING_HOVER}>
                            <span
                              className="inline-flex items-center text-amber"
                              aria-label="Not working"
                            >
                              <TriangleAlert
                                className="size-4"
                                aria-hidden="true"
                              />
                            </span>
                          </HoverText>
                        ) : null}

                        {partListing && (
                          <Button
                            variant="plain"
                            onClick={() => onOpenListing(part.modId)}
                          >
                            Open
                          </Button>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      </section>

      {editor?.bar}

      <Confirm
        title="Remove?"
        open={confirmRemoveOpen && Boolean(installed)}
        confirmLabel="Remove"
        cancelLabel="Cancel"
        onConfirm={() => {
          setConfirmRemoveOpen(false);
          onRemove?.();
        }}
        onCancel={() => setConfirmRemoveOpen(false)}
      />
    </div>
  );
}
