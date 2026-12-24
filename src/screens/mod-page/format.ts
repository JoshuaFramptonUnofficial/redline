import type { InstallStage } from "@/bridge/types";
import type { CataloguePart } from "@/catalogue/types";

const SHORT_MONTHS = [
  "Jan",
  "Feb",
  "Mar",
  "Apr",
  "May",
  "Jun",
  "Jul",
  "Aug",
  "Sep",
  "Oct",
  "Nov",
  "Dec",
] as const;

const BYTE_UNITS = ["B", "KB", "MB", "GB", "TB"] as const;

const ISO_DATE_PREFIX = /^(\d{4})-(\d{2})-(\d{2})(?:$|[T ])/;

/**
 * Formats an ISO date (`"2026-12-07"`) or timestamp (`"2026-12-07T12:00:00Z"`)
 * as `"7 Dec"` in UTC, or `"—"` when empty or invalid.
 */
export function formatShortDate(isoDate: string): string {
  const trimmed = isoDate.trim();
  if (!trimmed) return "—";

  const match = ISO_DATE_PREFIX.exec(trimmed);
  if (match) {
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return "—";

    const dateCheck = new Date(Date.UTC(year, month - 1, day));
    if (
      dateCheck.getUTCFullYear() !== year ||
      dateCheck.getUTCMonth() !== month - 1 ||
      dateCheck.getUTCDate() !== day
    ) {
      return "—";
    }

    if (trimmed.length === 10) {
      return `${day} ${SHORT_MONTHS[month - 1]}`;
    }
  }

  const parsedMs = Date.parse(trimmed);
  if (!Number.isFinite(parsedMs)) return "—";

  const date = new Date(parsedMs);
  return `${date.getUTCDate()} ${SHORT_MONTHS[date.getUTCMonth()]}`;
}

/**
 * Formats a byte size as `"512 B"`, `"14.2 KB"`, `"322.5 MB"`, `"1.2 GB"`,
 * or `"—"` when zero, negative, or non-finite.
 */
export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "—";
  if (bytes < 1024) return `${Math.round(bytes)} B`;

  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  if (Math.round(value * 10) / 10 >= 1024 && unitIndex < BYTE_UNITS.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  const formatted = value.toFixed(1).replace(/\.0$/, "");
  return `${formatted} ${BYTE_UNITS[unitIndex]}`;
}

/**
 * Formats a non-negative integer count as `"0"`..`"999"`, `"1.2k"` / `"12k"`,
 * or `"1.2M"`.
 */
export function formatCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";

  const rounded = Math.round(count);
  if (rounded < 1_000) return String(rounded);

  if (rounded < 1_000_000) {
    const thousands = rounded / 1_000;
    if (Math.round(thousands * 10) / 10 >= 1_000) {
      return "1M";
    }
    return `${thousands.toFixed(1).replace(/\.0$/, "")}k`;
  }

  const millions = rounded / 1_000_000;
  return `${millions.toFixed(1).replace(/\.0$/, "")}M`;
}

/** Optional pack parts always start unticked (CONCEPT §3c, DESIGN-LANGUAGE §5.4). */
export function initialOptionalParts(_parts: readonly CataloguePart[]): Set<string> {
  return new Set<string>();
}

/** True when a pack has optional parts and every one of them is currently ticked. */
export function areAllOptionalPartsSelected(
  parts: readonly CataloguePart[],
  selectedOptional: ReadonlySet<string>,
): boolean {
  const optional = parts.filter((part) => !part.required);
  if (optional.length === 0) return false;
  return optional.every((part) => selectedOptional.has(part.modId));
}

/** Returns the next optional-part selection set after toggling "Select all". */
export function toggleAllOptionalParts(
  parts: readonly CataloguePart[],
  selectAll: boolean,
): Set<string> {
  if (!selectAll) return new Set<string>();
  return new Set(parts.filter((part) => !part.required).map((part) => part.modId));
}

/** Returns all required part IDs plus any currently ticked optional part IDs, in pack order. */
export function selectedPackPartIds(
  parts: readonly CataloguePart[],
  selectedOptional: ReadonlySet<string>,
): string[] {
  const seen = new Set<string>();
  const result: string[] = [];

  for (const part of parts) {
    if (!part.required && !selectedOptional.has(part.modId)) continue;
    if (seen.has(part.modId)) continue;
    seen.add(part.modId);
    result.push(part.modId);
  }

  return result;
}

/** Single-word player-facing label for an active install stage. */
export function formatInstallStage(stage: InstallStage): string {
  switch (stage) {
    case "downloading":
      return "Downloading";
    case "paused":
      return "Paused";
    case "verifying":
      return "Checking";
    case "scanning":
      return "Scanning";
    case "installing":
      return "Installing";
  }
}

/** Clamps and rounds an install progress percentage to an integer in 0..100. */
export function clampInstallPercent(percent: number): number {
  if (!Number.isFinite(percent)) return 0;
  return Math.min(100, Math.max(0, Math.round(percent)));
}

/** Formats downloaded/total bytes (e.g. `"1.2 GB / 2.8 GB"`), or null if total is unknown. */
export function formatDownloadBytesPair(
  bytesDone?: number,
  bytesTotal?: number,
): string | null {
  if (bytesTotal === undefined || !Number.isFinite(bytesTotal) || bytesTotal <= 0) {
    return null;
  }
  const doneLabel =
    bytesDone === undefined || !Number.isFinite(bytesDone) || bytesDone <= 0
      ? "0 B"
      : formatBytes(bytesDone);
  return `${doneLabel} / ${formatBytes(bytesTotal)}`;
}

/** Formats a paused download summary such as `"Paused · 42% (1.2 GB / 2.8 GB)"`. */
export function formatPausedSummary(paused: {
  percent: number;
  downloadedBytes: number;
  totalBytes: number;
}): string {
  const pct = clampInstallPercent(paused.percent);
  const bytesPair = formatDownloadBytesPair(paused.downloadedBytes, paused.totalBytes);
  return bytesPair ? `Paused · ${pct}% (${bytesPair})` : `Paused · ${pct}%`;
}
