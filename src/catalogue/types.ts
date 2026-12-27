// Types of the signed catalogue the server publishes and the Rust side hands
// over the bridge after checking its signature. The Rust crate in
// `src-tauri/src/catalogue` mirrors these types; the two must change together.

export type StatusLevel = "info" | "warning" | "critical";

export interface StatusMessage {
  level: StatusLevel;
  message: string;
  /** RFC 3339 in UTC, or null when the message has no end date. */
  until: string | null;
}

export interface NewsPost {
  id: string;
  title: string;
  date: string;
  picture: string | null;
  body: string;
}

export interface GameBuild {
  build: number;
  date: string;
  label: string | null;
}

export type ListingKind = "mod" | "pack" | "tool" | "overlay";

export type ListingLabel = "featured" | "testing" | "updated";

export type PulledReason = "unsafe" | "removed";

export interface CataloguePart {
  modId: string;
  required: boolean;
}

export interface CatalogueDependency {
  listingId: string;
  required: boolean;
}

export interface CatalogueVersion {
  version: string;
  gameBuild: number;
  date: string;
  notes: string;
  bundleSha256: string;
  sizeBytes: number;
  fileUrl: string;
  fallbackUrl: string | null;
  pulled: null | PulledReason;
  notWorkingOn: number[];
  /** Optional: it does not work on this build and every newer one, known in the list or not. */
  notWorkingFrom?: number;
  /**
   * Only a tool has it. The catalogue file writes null when its creator named none;
   * across the bridge the key is then absent, so a tool without it has no `startFile`.
   */
  startFile?: string | null;
  /**
   * Overlay versions only, optional: up to 64 lower-case, forward-slash relative paths that
   * characterise the overlay so a copy dropped into the game folder can be recognised.
   * Absent means no signature.
   */
  signaturePaths?: string[];
}

/**
 * A listing's optional YouTube video, checked by the server. The launcher never takes a web
 * address from it for the video itself: only the 11-character id, from which Rust builds the
 * address. `thumbnail` is the server's own copy on the files host, or null for a plain tile.
 */
export interface CatalogueVideo {
  /** Exactly 11 characters of `[A-Za-z0-9_-]`. */
  youtubeId: string;
  title: string | null;
  thumbnail: string | null;
}

export interface CatalogueListing {
  id: string;
  kind: ListingKind;
  category: string;
  title: string;
  creator: string;
  description: string;
  coOwners: string[];
  screenshots: string[];
  parts: CataloguePart[];
  /**
   * True for a mod that is one part of a pack: Browse and Trending do not list it and it is
   * installed only by installing its pack. Omitted (not false) when it is not. Its page, deep
   * links, availability and dependency checks still work on it.
   */
  packOnly?: boolean;
  /** The oldest Redline that can install this ("0.4.0"); absent when any can. */
  needsRedline?: string;
  /** True when the creator marked this listing as in testing. Omitted when false. */
  testing?: boolean;
  /** Optional listing labels (e.g. "featured", "testing", "updated"). Omitted when empty. */
  labels?: string[];
  /** Optional required/recommended listing dependencies (empty/omitted when none). */
  dependencies?: CatalogueDependency[];
  /** Always empty for now; its items are not defined yet. */
  addons: unknown[];
  donationLink: string | null;
  /** Optional source code repository link on an allowlisted HTTPS host (GitHub, GitLab, Codeberg). */
  sourceUrl?: string | null;
  /** Optional license label (e.g. "MIT", "All Rights Reserved"), omitted/null when blank. */
  license?: string | null;
  brokenForBuilds: number[];
  versions: CatalogueVersion[];
  /** Optional: absent means no video. */
  video?: CatalogueVideo;
}

export interface Catalogue {
  schemaVersion: 1;
  generatedAt: string;
  number: number;
  status: StatusMessage[];
  news: NewsPost[];
  builds: GameBuild[];
  listings: CatalogueListing[];
}
