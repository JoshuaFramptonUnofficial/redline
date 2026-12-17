import type { KeptFate, OverlayKeptFile } from "@/bridge/types";

/** The files an overlay result lists, or none when the result carries no list. */
export function keptFilesOf(result: object): OverlayKeptFile[] {
  const files = (result as { keptFiles?: unknown }).keptFiles;
  return Array.isArray(files) ? (files as OverlayKeptFile[]) : [];
}

function fileName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] || path;
}

/** "A", "A and B", "A, B and C", then "A, B and 2 more" from four files on. */
function nameFiles(paths: readonly string[]): string {
  const names = paths.map(fileName);
  if (names.length === 1) return names[0];
  if (names.length === 2) return `${names[0]} and ${names[1]}`;
  if (names.length === 3) return `${names[0]}, ${names[1]} and ${names[2]}`;
  return `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

const SENTENCES: Record<KeptFate, (names: string, count: number) => string> = {
  keptInPlace: (names) => `Kept your changes to ${names}.`,
  movedAside: (names, count) =>
    `Saved your copy of ${names} in Redline's Overlays folder, because the update ${
      count === 1 ? "has its own version of that file" : "has its own version of those files"
    }.`,
  savedForLater: (names) => `Saved your changes to ${names}. They come back when you turn this on.`,
  keptCopy: (names) => `Kept a copy of your changed ${names} in Redline's Overlays folder.`,
};

const ORDER: KeptFate[] = ["keptInPlace", "movedAside", "savedForLater", "keptCopy"];

/**
 * The plain notice for the files of an overlay the player had changed, or null when there are
 * none. One short sentence per kind of outcome, with the file names and never a path.
 */
export function describeKeptFiles(files: readonly OverlayKeptFile[]): string | null {
  const sentences: string[] = [];
  for (const fate of ORDER) {
    const paths = files.filter((file) => file.fate === fate).map((file) => file.path);
    if (paths.length > 0) sentences.push(SENTENCES[fate](nameFiles(paths), paths.length));
  }
  return sentences.length > 0 ? sentences.join(" ") : null;
}
