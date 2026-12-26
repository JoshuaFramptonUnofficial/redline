import type {
  BugReport,
  InstalledModInfo,
  LogRedactionCounts,
  ReportKnownKind,
  ReportStatus,
  ReportSubject,
  SubmitBugReportInput,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import {
  formatBytes,
  formatCount,
  formatShortDate,
} from "@/screens/mod-page/format";

export { formatBytes, formatCount, formatShortDate };

/** Exact FIRST-BUILD-SPEC F9 game-bug redirect sentence. */
export const GAME_BUG_REDIRECT_TEXT =
  "Please report it through the game's own bug report, or in the Bug reports channel on Discord.";

/** Official Discord Bug reports channel URL (rendered as plain copyable text, never a link). */
export const DISCORD_BUG_REPORTS_URL =
  "https://discord.com/channels/835184377780502529/1229198182047682682";

/** Sentinel option value for "Redline (the launcher)" in the report form picker. */
export const REDLINE_SUBJECT_ID = "__redline__";

/** Display label shown where a mod's name goes on Redline reports. */
export const REDLINE_SUBJECT_LABEL = "Redline";

/** Sentinel option value for "Suggestion" in the report form picker. */
export const SUGGESTION_SUBJECT_ID = "__suggestion__";

/** Display label shown where a mod's name goes on suggestions. */
export const SUGGESTION_SUBJECT_LABEL = "Suggestion";

/** The picker's name for a suggestion that is about no mod in particular. */
export const GENERAL_SUGGESTION_LABEL = "General suggestion";

/** True for every suggestion: a general one, or one about a mod. */
export function isAnySuggestion(report: {
  subject: ReportSubject;
  isSuggestion?: boolean;
}): boolean {
  return report.subject === "suggestion" || Boolean(report.isSuggestion);
}

/** Sentinel option value for "No mod (game bug)" in the report form mod picker. */
export const NO_MOD_GAME_BUG_ID = "__game_bug__";

export const REPORT_TITLE_MIN = 5;
export const REPORT_TITLE_MAX = 160;
export const REPORT_DESCRIPTION_MIN = 10;
export const REPORT_DESCRIPTION_MAX = 8000;
export const REPORT_STEPS_MAX = 4000;
export const REPORT_DISCORD_MAX = 64;
export const FLAG_REASON_MIN = 1;
export const FLAG_REASON_MAX = 500;
export const MAX_DRAFT_IMAGES = 4;
export const MAX_DRAFT_CLIPS = 1;

export type ReportScope =
  | "all"
  | "installed"
  | "mod"
  | "launcher"
  | "suggestion";

export type ReportBoardColumnStatus = "open" | "known" | "fixed";

export interface GroupedReports {
  open: BugReport[];
  known: BugReport[];
  fixed: BugReport[];
}

export interface ReportStackGroup {
  stackKey: string;
  subjectKey: string;
  title: string;
  reports: BugReport[];
  totalMeToo: number;
  hasNotWorkingOnBuild: boolean;
  hasReply: boolean;
}

export const EXPANDED_REPORT_STACKS_STORAGE_KEY =
  "redline.reports.expandedStacks.v1";

export interface ReportModPickerOption {
  id: string;
  label: string;
  kind: "launcher" | "suggestion" | "installed" | "catalogue" | "game_bug";
}

export interface ReportFormDraft {
  modId: string | null;
  gameBuildInput: string;
  title: string;
  description: string;
  steps: string;
  reporterDiscord: string;
  /** The player chose Suggestion for the picked mod. */
  isSuggestion?: boolean;
}

export interface ReportFormErrors {
  modId?: string;
  gameBuild?: string;
  title?: string;
  description?: string;
  steps?: string;
  reporterDiscord?: string;
}

export interface RedactionCategorySummary {
  key: keyof LogRedactionCounts;
  label: string;
  count: number;
}

export function isReportScope(value: string): value is ReportScope {
  return (
    value === "all" ||
    value === "installed" ||
    value === "mod" ||
    value === "launcher" ||
    value === "suggestion"
  );
}

/** Maps the form picker's selected value to the report subject it sends. */
export function resolveSubjectFromSelection(
  selectedId: string | null,
): ReportSubject {
  if (selectedId === REDLINE_SUBJECT_ID) return "launcher";
  if (selectedId === SUGGESTION_SUBJECT_ID) return "suggestion";
  return "mod";
}

/** Resolves a mod ID to its catalogue title, installed display name, or raw ID fallback. */
export function resolveModTitle(
  modId: string | null,
  listings: readonly CatalogueListing[],
  installedMods?: readonly InstalledModInfo[],
): string {
  if (modId === null) {
    return REDLINE_SUBJECT_LABEL;
  }

  const listing = listings.find((item) => item.id === modId);
  if (listing && listing.title.trim().length > 0) {
    return listing.title;
  }

  const installed = installedMods?.find((item) => item.id === modId);
  if (installed && installed.displayName.trim().length > 0) {
    return installed.displayName;
  }

  return modId;
}

/** Resolves the display title for a bug report or queued report ("Redline", "Suggestion" or mod title). */
export function resolveReportSubjectTitle(
  report: { subject: ReportSubject; modId: string | null },
  listings: readonly CatalogueListing[],
  installedMods?: readonly InstalledModInfo[],
): string {
  if (report.subject === "suggestion") {
    return SUGGESTION_SUBJECT_LABEL;
  }
  if (report.subject === "launcher" || report.modId === null) {
    return REDLINE_SUBJECT_LABEL;
  }
  return resolveModTitle(report.modId, listings, installedMods);
}

/** Resolves the version label shown beside a report's subject ("launcherVersion" or mod "version"). */
export function resolveReportVersionLabel(report: {
  subject: ReportSubject;
  version: string | null;
  launcherVersion: string | null;
}): string | null {
  const raw =
    report.subject === "launcher" || report.subject === "suggestion"
      ? report.launcherVersion
      : report.version;
  const trimmed = raw?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : null;
}

/**
 * Default log checkbox state for the report form (D19):
 * - Redline report: launcher log ticked by default (if available), game log unticked.
 * - Mod report: game log ticked by default (if available), launcher log unticked.
 * - Suggestion: no logs at all.
 */
export function resolveDefaultLogAttachments(
  subject: ReportSubject,
  gameLogAvailable: boolean,
  launcherLogAvailable: boolean,
): { attachLog: boolean; attachLauncherLog: boolean } {
  if (subject === "suggestion") {
    return { attachLog: false, attachLauncherLog: false };
  }
  if (subject === "launcher") {
    return {
      attachLog: false,
      attachLauncherLog: launcherLogAvailable,
    };
  }
  return {
    attachLog: gameLogAvailable,
    attachLauncherLog: false,
  };
}

/**
 * Picks the default version to pre-fill for a mod: the installed version if the mod
 * is installed on this PC, otherwise the newest published version in the catalogue.
 */
export function resolveDefaultModVersion(
  modId: string,
  listings: readonly CatalogueListing[],
  installedMods: readonly InstalledModInfo[],
): string | null {
  const installed = installedMods.find((item) => item.id === modId);
  if (installed && installed.version.trim().length > 0) {
    return installed.version.trim();
  }

  const listing = listings.find((item) => item.id === modId);
  if (!listing || listing.versions.length === 0) {
    return null;
  }

  const sorted = [...listing.versions].sort((a, b) => {
    const timeA = Date.parse(a.date);
    const timeB = Date.parse(b.date);
    if (Number.isFinite(timeA) && Number.isFinite(timeB) && timeA !== timeB) {
      return timeB - timeA;
    }
    return b.gameBuild - a.gameBuild;
  });

  const newest = sorted[0]?.version.trim();
  return newest && newest.length > 0 ? newest : null;
}

/**
 * Builds subject-picker options for the report form:
 * 1. "Redline (the launcher)"
 * 2. "General suggestion"
 * 3. Installed mods (sorted by display title, marked "(Installed)")
 * 4. Remaining catalogue listings (sorted by title)
 * 5. "No mod (game bug)" at the end
 */
export function buildModPickerOptions(
  listings: readonly CatalogueListing[],
  installedMods: readonly InstalledModInfo[],
): ReportModPickerOption[] {
  const listingById = new Map<string, CatalogueListing>();
  for (const listing of listings) {
    listingById.set(listing.id, listing);
  }

  const installedIds = new Set<string>();
  const installedOptions: ReportModPickerOption[] = [];

  for (const mod of installedMods) {
    if (installedIds.has(mod.id)) continue;
    installedIds.add(mod.id);
    const title = listingById.get(mod.id)?.title.trim() || mod.displayName.trim() || mod.id;
    installedOptions.push({
      id: mod.id,
      label: `${title} (Installed)`,
      kind: "installed",
    });
  }

  installedOptions.sort((a, b) => a.label.localeCompare(b.label));

  const catalogueOptions: ReportModPickerOption[] = listings
    .filter((listing) => !installedIds.has(listing.id))
    .map((listing) => ({
      id: listing.id,
      label: listing.title,
      kind: "catalogue" as const,
    }))
    .sort((a, b) => a.label.localeCompare(b.label));

  return [
    {
      id: REDLINE_SUBJECT_ID,
      label: "Redline (the launcher)",
      kind: "launcher",
    },
    {
      id: SUGGESTION_SUBJECT_ID,
      label: GENERAL_SUGGESTION_LABEL,
      kind: "suggestion",
    },
    ...installedOptions,
    ...catalogueOptions,
    {
      id: NO_MOD_GAME_BUG_ID,
      label: "No mod (game bug)",
      kind: "game_bug",
    },
  ];
}

/** Filters reports for the board columns according to scope, selected mod, and game-bug toggle. */
export function filterReportsForBoard(
  reports: readonly BugReport[],
  options: {
    scope: ReportScope;
    selectedModId: string | null;
    installedModIds: readonly string[];
    showGameBugs: boolean;
  },
): BugReport[] {
  const installedSet =
    options.scope === "installed" ? new Set(options.installedModIds) : null;

  return reports.filter((report) => {
    if (!options.showGameBugs && report.isGameBug) {
      return false;
    }

    if (options.scope === "launcher") {
      return report.subject === "launcher";
    }

    if (options.scope === "suggestion") {
      return isAnySuggestion(report);
    }

    if (options.scope === "installed" && installedSet) {
      return (
        report.subject === "mod" &&
        report.modId !== null &&
        installedSet.has(report.modId)
      );
    }

    if (options.scope === "mod" && options.selectedModId) {
      return report.subject === "mod" && report.modId === options.selectedModId;
    }

    return true;
  });
}

/** Splits reports into the three board columns (Open, Known, Fixed) preserving order. */
export function groupReportsByStatus(
  reports: readonly BugReport[],
): GroupedReports {
  const grouped: GroupedReports = {
    open: [],
    known: [],
    fixed: [],
  };

  for (const report of reports) {
    if (report.status === "open") {
      grouped.open.push(report);
    } else if (report.status === "known") {
      grouped.known.push(report);
    } else {
      grouped.fixed.push(report);
    }
  }

  return grouped;
}

function resolveReportSubjectKey(report: {
  subject: ReportSubject;
  modId: string | null;
}): string {
  if (report.subject === "suggestion") {
    return "suggestion";
  }
  if (report.subject === "launcher" || report.modId === null) {
    return "launcher";
  }
  return `mod:${report.modId}`;
}

function reportHasReply(report: BugReport): boolean {
  const isAdminReport =
    report.subject === "launcher" || report.subject === "suggestion";
  const replyText = isAdminReport
    ? (report.adminReply ?? report.creatorReply)
    : report.creatorReply;
  return replyText !== null && replyText !== undefined && replyText.trim().length > 0;
}

/**
 * Groups reports within a single board column (`open`, `known`, or `fixed`) by subject
 * (mod ID, Redline launcher, or Suggestion). Preserves group order by each group's first
 * report in `items` and preserves report order within each group.
 */
export function groupColumnReportsBySubject(
  statusKey: ReportBoardColumnStatus,
  items: readonly BugReport[],
  listings: readonly CatalogueListing[],
): ReportStackGroup[] {
  const groups = new Map<string, ReportStackGroup>();

  for (const report of items) {
    const subjectKey = resolveReportSubjectKey(report);
    const stackKey = `${statusKey}:${subjectKey}`;
    const hasReply = reportHasReply(report);
    const existing = groups.get(stackKey);

    if (existing) {
      existing.reports.push(report);
      existing.totalMeToo += report.meTooCount;
      existing.hasNotWorkingOnBuild ||= report.notWorkingOnBuild && !report.isSuggestion;
      existing.hasReply ||= hasReply;
    } else {
      groups.set(stackKey, {
        stackKey,
        subjectKey,
        title: resolveReportSubjectTitle(report, listings),
        reports: [report],
        totalMeToo: report.meTooCount,
        hasNotWorkingOnBuild: report.notWorkingOnBuild && !report.isSuggestion,
        hasReply,
      });
    }
  }

  return [...groups.values()];
}

function resolveDefaultStorage(): Pick<Storage, "getItem" | "setItem"> | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Reads persisted expanded report stack keys from localStorage (returns empty set when unavailable). */
export function readPersistedExpandedStacks(
  storage?: Pick<Storage, "getItem"> | null,
): Set<string> {
  try {
    const target = storage !== undefined ? storage : resolveDefaultStorage();
    if (!target) return new Set();
    const raw = target.getItem(EXPANDED_REPORT_STACKS_STORAGE_KEY);
    if (!raw) return new Set();
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (entry): entry is string => typeof entry === "string" && entry.length > 0,
      ),
    );
  } catch {
    return new Set();
  }
}

/** Persists expanded report stack keys to localStorage, ignoring unavailable or quota-limited storage. */
export function writePersistedExpandedStacks(
  expanded: ReadonlySet<string>,
  storage?: Pick<Storage, "setItem"> | null,
): void {
  try {
    const target = storage !== undefined ? storage : resolveDefaultStorage();
    if (!target) return;
    target.setItem(
      EXPANDED_REPORT_STACKS_STORAGE_KEY,
      JSON.stringify([...expanded]),
    );
  } catch {
    // Ignore storage errors in restricted environments.
  }
}

/** Returns a new set with `stackKey` toggled on or off. */
export function toggleExpandedStackKey(
  current: ReadonlySet<string>,
  stackKey: string,
): Set<string> {
  const next = new Set(current);
  if (next.has(stackKey)) {
    next.delete(stackKey);
  } else {
    next.add(stackKey);
  }
  return next;
}

/** Player-facing status label for detail headers and pills. */
export function formatReportStatusLabel(report: {
  status: ReportStatus;
  knownKind: ReportKnownKind | null;
  fixedInVersion: string | null;
}): string {
  if (report.status === "open") {
    return "Open";
  }

  if (report.status === "known") {
    if (report.knownKind === "wont_fix") return "Won't fix";
    if (report.knownKind === "accepted") return "Accepted";
    return "Known";
  }

  const fixedVersion = report.fixedInVersion?.trim();
  return fixedVersion ? `Fixed in ${fixedVersion}` : "Fixed";
}

/** Optional sub-label displayed on Known and Fixed board cards. */
export function formatReportCardSubLabel(report: {
  status: ReportStatus;
  knownKind: ReportKnownKind | null;
  fixedInVersion: string | null;
}): string | null {
  if (report.status === "known") {
    if (report.knownKind === "wont_fix") return "Won't fix";
    if (report.knownKind === "accepted") return "Accepted";
    return null;
  }

  if (report.status === "fixed") {
    const fixedVersion = report.fixedInVersion?.trim();
    return fixedVersion ? `Fixed in ${fixedVersion}` : null;
  }

  return null;
}

/** Parses a positive integer game build string, returning null when invalid. */
export function parseGameBuild(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

/** Validates anonymous bug report fields before submission. */
export function validateReportForm(draft: ReportFormDraft): ReportFormErrors {
  const errors: ReportFormErrors = {};
  const isLauncher = draft.modId === REDLINE_SUBJECT_ID;
  const isSuggestion = draft.modId === SUGGESTION_SUBJECT_ID;

  if (!draft.modId || draft.modId === NO_MOD_GAME_BUG_ID) {
    errors.modId = "Choose a mod, Redline or a general suggestion.";
  }

  if (isSuggestion) {
    // A suggestion has no game build and no steps.
  } else if (isLauncher) {
    if (
      draft.gameBuildInput.trim().length > 0 &&
      parseGameBuild(draft.gameBuildInput) === null
    ) {
      errors.gameBuild = "Enter a valid game build number.";
    }
  } else if (parseGameBuild(draft.gameBuildInput) === null) {
    errors.gameBuild = "Enter a valid game build number.";
  }

  const title = draft.title.trim();
  if (title.length < REPORT_TITLE_MIN) {
    errors.title = `Title must be at least ${REPORT_TITLE_MIN} characters.`;
  } else if (title.length > REPORT_TITLE_MAX) {
    errors.title = `Title must be ${REPORT_TITLE_MAX} characters or fewer.`;
  }

  const description = draft.description.trim();
  if (description.length < REPORT_DESCRIPTION_MIN) {
    errors.description = `Description must be at least ${REPORT_DESCRIPTION_MIN} characters.`;
  } else if (description.length > REPORT_DESCRIPTION_MAX) {
    errors.description = `Description must be ${REPORT_DESCRIPTION_MAX} characters or fewer.`;
  }

  const steps = draft.steps.trim();
  if (!isSuggestion && !draft.isSuggestion && steps.length > REPORT_STEPS_MAX) {
    errors.steps = `Steps must be ${REPORT_STEPS_MAX} characters or fewer.`;
  }

  const discord = draft.reporterDiscord.trim();
  if (discord.length > REPORT_DISCORD_MAX) {
    errors.reporterDiscord = `Discord handle must be ${REPORT_DISCORD_MAX} characters or fewer.`;
  }

  return errors;
}

/** Builds a normalized wire payload from the report form's current values (D19). */
export function buildSubmitBugReportInput(params: {
  selectedModId: string;
  version: string;
  launcherVersion: string;
  gameBuildInput: string;
  title: string;
  description: string;
  steps: string;
  reporterDiscord: string;
  notWorkingOnBuild: boolean;
  attachmentIds: string[];
  attachLog: boolean;
  attachLauncherLog: boolean;
  showAuthorName?: boolean;
  /** The player chose Suggestion for the picked mod; ignored for anything but a mod. */
  isSuggestion?: boolean;
}): SubmitBugReportInput {
  const subject = resolveSubjectFromSelection(params.selectedModId);
  const isLauncher = subject === "launcher";
  const isGeneralSuggestion = subject === "suggestion";
  const isModSuggestion = subject === "mod" && Boolean(params.isSuggestion);
  // Neither sort of suggestion carries steps, logs or a not-working mark.
  const isSuggestion = isGeneralSuggestion || isModSuggestion;
  const aboutRedline = isLauncher || isGeneralSuggestion;
  const trimmedVersion = params.version.trim();
  const trimmedLauncherVersion = params.launcherVersion.trim();
  const trimmedDiscord = params.reporterDiscord.trim();
  const parsedBuild = isGeneralSuggestion ? null : parseGameBuild(params.gameBuildInput);

  return {
    subject,
    modId: aboutRedline ? null : params.selectedModId,
    launcherVersion: aboutRedline ? trimmedLauncherVersion || null : null,
    version: aboutRedline ? null : trimmedVersion.length > 0 ? trimmedVersion : null,
    gameBuild: parsedBuild,
    title: params.title.trim(),
    description: params.description.trim(),
    steps: isSuggestion ? "" : params.steps.trim(),
    reporterDiscord: trimmedDiscord.length > 0 ? trimmedDiscord : null,
    notWorkingOnBuild: aboutRedline || isSuggestion ? false : params.notWorkingOnBuild,
    attachmentIds: params.attachmentIds,
    attachLog: isSuggestion ? false : params.attachLog,
    attachLauncherLog: isSuggestion ? false : params.attachLauncherLog,
    ...(isModSuggestion ? { isSuggestion: true } : {}),
    ...(params.showAuthorName !== undefined
      ? { showAuthorName: params.showAuthorName }
      : {}),
  };
}

export function hasReportFormErrors(errors: ReportFormErrors): boolean {
  return Object.keys(errors).length > 0;
}

/** Validates the reason entered in the "Report this post" confirm dialog. */
export function validateFlagReason(reason: string): string | null {
  const trimmed = reason.trim();
  if (trimmed.length < FLAG_REASON_MIN) {
    return "Enter a reason for reporting this post.";
  }
  if (trimmed.length > FLAG_REASON_MAX) {
    return `Reason must be ${FLAG_REASON_MAX} characters or fewer.`;
  }
  return null;
}

/** Returns all four scrubbed log categories with their counts. */
export function formatRedactionSummary(
  redactions: LogRedactionCounts,
): RedactionCategorySummary[] {
  return [
    { key: "usernames", label: "User names", count: redactions.usernames },
    { key: "steamIds", label: "Steam IDs", count: redactions.steamIds },
    { key: "emails", label: "Emails", count: redactions.emails },
    { key: "ips", label: "IP addresses", count: redactions.ips },
  ];
}

export function totalRedactions(redactions: LogRedactionCounts): number {
  return (
    redactions.usernames +
    redactions.steamIds +
    redactions.emails +
    redactions.ips
  );
}

/** Formats a calm retry-after hint for 429 rate-limit responses. */
export function formatRetryAfter(retryAfterSecs: number | null): string {
  if (retryAfterSecs === null || !Number.isFinite(retryAfterSecs) || retryAfterSecs <= 0) {
    return "Try again shortly.";
  }
  const secs = Math.ceil(retryAfterSecs);
  if (secs < 60) {
    return `Try again in ${secs} ${secs === 1 ? "second" : "seconds"}.`;
  }
  const mins = Math.ceil(secs / 60);
  return `Try again in ${mins} ${mins === 1 ? "minute" : "minutes"}.`;
}

export { copyTextToClipboard } from "@/lib/clipboard";

/** True when the report form holds anything the player typed or attached, so leaving would lose it. */
export function hasUnsavedReportText(fields: {
  title: string;
  description: string;
  steps: string;
  reporterDiscord: string;
  attachmentCount: number;
}): boolean {
  return (
    fields.title.trim() !== "" ||
    fields.description.trim() !== "" ||
    fields.steps.trim() !== "" ||
    fields.reporterDiscord.trim() !== "" ||
    fields.attachmentCount > 0
  );
}
