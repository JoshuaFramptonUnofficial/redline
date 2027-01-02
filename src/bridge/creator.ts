// Creator tools: what a creator does with their own mods from the launcher. The creator session's
// token stays in Rust; nothing here holds a token, a path or a web address of the server.
import type { ListingKind } from "@/catalogue/types";
import type { ReportKnownKind, ReportStatus } from "./types";

export interface CreatorPerson {
  id: string;
  displayName: string;
  /** A Trusted creator's edits are live at once; a new version waits in a short hold. */
  trusted: boolean;
  hasTwoFactor: boolean;
}

export interface CreatorProfile extends CreatorPerson {
  termsAccepted: boolean;
  /** Whether a donation link may be set; null when the server does not say. */
  canSetDonationLink: boolean | null;
}

export interface UnlockedSession {
  creator: CreatorPerson;
  expiresAt: string;
}

export interface CreatorStatus {
  /** False while creator tools are switched off for everybody. */
  enabled: boolean;
  /** Null for somebody who is not a creator, or not signed in. */
  creator: CreatorProfile | null;
  /** Null while the tools are not open. */
  unlocked: UnlockedSession | null;
}

export interface CreatorLabel {
  label: string;
  expiresAt: string | null;
}

export interface CreatorModSummary {
  id: string;
  kind: ListingKind;
  category: string;
  title: string;
  isOwner: boolean;
  published: boolean;
  hidden: boolean;
  packOnly: boolean;
  latestVersion: string | null;
  openReportCount: number;
  waitingReviews: number;
  coverUrl: string | null;
  updatedAt: string;
}

export interface CreatorVideo {
  videoId: string;
  title: string | null;
  channel: string | null;
  hidden: boolean;
}

export interface CreatorVersion {
  version: string;
  gameBuild: number;
  date: string;
  notes: string;
  notWorkingOn: number[];
  /** Not on this build and every newer one. */
  notWorkingFrom: number | null;
  published: boolean;
  isNewestPublished: boolean;
}

/** One of the creator's mods as it is on the server now. */
export interface CreatorMod {
  id: string;
  kind: ListingKind;
  category: string;
  title: string;
  description: string;
  screenshots: string[];
  video: CreatorVideo | null;
  donationLink: string | null;
  sourceUrl: string | null;
  license: string | null;
  published: boolean;
  hidden: boolean;
  isOwner: boolean;
  labels: CreatorLabel[];
  /** Until then the "updated" label cannot be set again. */
  updatedLabelCooldownUntil: string | null;
  versions: CreatorVersion[];
  openReportCount: number;
  updatedAt: string;
}

export type CreatorSubmissionType =
  | "new_listing"
  | "new_version"
  | "listing_edit"
  | "tool"
  | "new_pack"
  | "pack_update";

export type CreatorSubmissionState =
  | "waiting"
  | "queued"
  | "hold"
  | "pulled"
  | "approved"
  | "rejected"
  | "cancelled";

/** Something the creator sent, and where it is now. */
export interface CreatorSubmission {
  id: string;
  type: CreatorSubmissionType;
  state: CreatorSubmissionState;
  listingId: string | null;
  title: string | null;
  version: string | null;
  checksStatus: "waiting" | "passed" | "failed";
  checksReasons: string[];
  checksWarnings: string[];
  holdUntil: string | null;
  decisionReason: string | null;
  createdAt: string;
}

export interface OpenedMod {
  mod: CreatorMod;
  /** Changes with every change a save could overwrite; sent back with each save. */
  revision: string;
  waitingEdit: CreatorSubmission | null;
}

export interface SavedMod {
  mod: CreatorMod;
  revision: string;
  submission: CreatorSubmission | null;
}

/** Only what changed is there. Null removes a value. */
export interface DirectChanges {
  /** All labels the creator wants on, of "testing" and "updated". */
  labels?: string[];
  sourceUrl?: string | null;
}

export interface ReviewChanges {
  title?: string;
  description?: string;
  category?: string;
  donationLink?: string | null;
  license?: string | null;
  video?: { videoId: string } | null;
  /** Keys from `addPictures` that are new in `screenshotsOrder`. */
  pendingScreenshots?: string[];
  /** Every picture the page should have, in order. */
  screenshotsOrder?: string[];
}

export interface SaveChanges {
  revision: string;
  direct?: DirectChanges;
  review?: ReviewChanges;
  rightsConfirmed?: boolean;
}

export interface VersionChanges {
  revision: string;
  notes?: string;
  notWorkingOn?: number[];
  notWorkingFrom?: number | null;
  gameBuild?: number;
}

/** A picture that is on the server but on no page yet. */
export interface PendingPicture {
  key: string;
  name: string;
  previewDataUrl: string;
}

export interface AddedPictures {
  pictures: PendingPicture[];
  /** Why some of the picked files were left out. */
  problem: { code: string; message: string } | null;
}

export interface PickedModFile {
  handle: string;
  name: string;
  sizeBytes: number;
}

export interface UploadProgress {
  handle: string;
  sentBytes: number;
  totalBytes: number;
}

export interface UploadResult {
  outcome: "done" | "paused" | "cancelled";
  /** The id and version written inside the file, when they could be read. */
  manifestId: string | null;
  manifestVersion: string | null;
}

export interface NewVersion {
  handle: string;
  version: string;
  gameBuild: number;
  notes?: string;
  rightsConfirmed: boolean;
  /** A fresh 2FA code, needed from a Trusted creator. */
  code?: string;
}

export interface CreatorBuild {
  build: number;
  label: string | null;
  latest: boolean;
}

export type CreatorReportResolution = "not_a_bug" | "duplicate";

export interface CreatorReport {
  id: string;
  modId: string;
  modTitle: string;
  version: string | null;
  gameBuild: number;
  title: string;
  status: ReportStatus;
  knownKind: ReportKnownKind | null;
  fixedInVersion: string | null;
  resolution: CreatorReportResolution | null;
  resolutionReason: string | null;
  isGameBug: boolean;
  isSuggestion: boolean;
  meTooCount: number;
  attachmentCount: number;
  hasPrivateLog: boolean;
  hasCreatorReply: boolean;
  creatorReply: string | null;
  /** The public reply on a report about Redline itself; only an admin's answers carry it. */
  adminReply?: string | null;
  adminReplyAt?: string | null;
  createdAt: string;
}

export interface ReportStatusChange {
  status: ReportStatus;
  knownKind?: ReportKnownKind;
  fixedInVersion?: string;
}

/** Why a creator action did not happen. The interface acts on `code` and shows `message`. */
export class CreatorError extends Error {
  readonly code: string;
  /** The newer copy of the mod, with `EDIT_CONFLICT`. */
  readonly conflict: { mod: CreatorMod; revision: string } | null;

  constructor(
    code: string,
    message: string,
    conflict: { mod: CreatorMod; revision: string } | null = null,
  ) {
    super(message);
    this.name = "CreatorError";
    this.code = code;
    this.conflict = conflict;
  }
}

/** Turns whatever a call threw into a `CreatorError`, so every screen reads one kind of error. */
export function toCreatorError(cause: unknown): CreatorError {
  if (cause instanceof CreatorError) return cause;
  if (typeof cause === "object" && cause !== null && "code" in cause && "message" in cause) {
    const { code, message, conflict } = cause as {
      code: unknown;
      message: unknown;
      conflict?: { mod: CreatorMod; revision: string } | null;
    };
    if (typeof code === "string" && typeof message === "string") {
      return new CreatorError(code, message, conflict ?? null);
    }
  }
  return new CreatorError("UNEXPECTED", "Something went wrong. Try again.");
}

/** What one person can do with one report. */
export interface ReportDesk {
  openReport(reportId: string): Promise<CreatorReport>;
  replyReport(reportId: string, reply: string): Promise<CreatorReport>;
  setReportStatus(reportId: string, change: ReportStatusChange): Promise<CreatorReport>;
  setReportResolution(
    reportId: string,
    resolution: CreatorReportResolution | null,
    reason?: string,
  ): Promise<CreatorReport>;
  setReportGameBug(reportId: string, isGameBug: boolean): Promise<CreatorReport>;
  setReportSuggestion(reportId: string, isSuggestion: boolean): Promise<CreatorReport>;
}

/** Every call that fails throws a `CreatorError`. */
export interface CreatorBridge extends ReportDesk {
  /** The same for an admin, on any report. The server refuses everybody else. */
  readonly admin: ReportDesk;

  status(): Promise<CreatorStatus>;
  /** Opens the tools. The Discord sign-in is all it takes. */
  open(): Promise<UnlockedSession>;
  /** Calls `listener` once each time the open session ends, whatever ended it. */
  onLocked(listener: () => void): () => void;

  listMods(): Promise<CreatorModSummary[]>;
  openMod(modId: string): Promise<OpenedMod>;
  saveMod(modId: string, changes: SaveChanges): Promise<SavedMod>;
  saveVersion(modId: string, version: string, changes: VersionChanges): Promise<SavedMod>;
  /** Picture order, live at once. Trusted creators only. */
  savePictures(modId: string, revision: string, order: string[]): Promise<SavedMod>;
  /** Opens the system's file picker; `room` is how many pictures still fit. */
  addPictures(room: number): Promise<AddedPictures>;

  /** Opens the system's file picker. Null when nothing was picked. */
  pickModFile(kind: "mod" | "overlay" | "tool"): Promise<PickedModFile | null>;
  /** Sends the picked file, or goes on after a pause or an error. */
  uploadModFile(handle: string): Promise<UploadResult>;
  onUploadProgress(listener: (progress: UploadProgress) => void): () => void;
  controlUpload(handle: string, wish: "pause" | "cancel"): Promise<void>;
  forgetModFile(): Promise<void>;
  sendVersion(modId: string, newVersion: NewVersion): Promise<CreatorSubmission>;

  listSubmissions(): Promise<CreatorSubmission[]>;
  cancelSubmission(submissionId: string): Promise<void>;
  listBuilds(): Promise<CreatorBuild[]>;

  listReports(modId: string): Promise<CreatorReport[]>;

  /** Opens the Creator Portal in the browser. */
  openPortal(): Promise<void>;
}
