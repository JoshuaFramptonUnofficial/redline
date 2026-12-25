// The pure rules of sending a new version: what is still missing, and what became of it.
import type { CreatorSubmission, UploadResult } from "@/bridge/creator";
import type { ListingKind } from "@/catalogue/types";
import { MAX_NOTES } from "./edit-draft";

export interface NewVersionDraft {
  version: string;
  notes: string;
  gameBuild: number | null;
  rightsConfirmed: boolean;
}

export const EMPTY_VERSION: NewVersionDraft = {
  version: "",
  notes: "",
  gameBuild: null,
  rightsConfirmed: false,
};

/** A pack is put together from other mods, so its updates stay in the portal. */
export function updatesHere(kind: ListingKind): kind is Exclude<ListingKind, "pack"> {
  return kind !== "pack";
}

const VERSION_NAME = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** What is wrong with the version name, or null. An empty one is only not done yet. */
export function versionProblem(name: string, taken: readonly string[]): string | null {
  const version = name.trim();
  if (!version) return null;
  if (!VERSION_NAME.test(version)) return "Use letters, numbers, dots and dashes.";
  return taken.includes(version) ? "This version exists already." : null;
}

export function notesProblem(notes: string): string | null {
  return notes.trim().length > MAX_NOTES ? `Up to ${MAX_NOTES.toLocaleString("en")} characters.` : null;
}

export function readyToSend(
  draft: NewVersionDraft,
  uploaded: boolean,
  taken: readonly string[],
): boolean {
  return (
    uploaded &&
    draft.version.trim() !== "" &&
    versionProblem(draft.version, taken) === null &&
    notesProblem(draft.notes) === null &&
    draft.gameBuild !== null &&
    draft.rightsConfirmed
  );
}

/** A quiet word when the file calls itself something else than the page does. */
export function manifestHint(
  modId: string,
  version: string,
  file: Pick<UploadResult, "manifestId" | "manifestVersion"> | null,
): string | null {
  if (file?.manifestId && file.manifestId !== modId) {
    return `The file says its id is ${file.manifestId}. Is it the right one?`;
  }
  if (file?.manifestVersion && version.trim() && file.manifestVersion !== version.trim()) {
    return `The file says its version is ${file.manifestVersion}.`;
  }
  return null;
}

const OPEN_STATES = new Set<CreatorSubmission["state"]>(["waiting", "queued", "hold", "pulled"]);

/** Still on its way: not live, not refused, not taken back. */
export function isWaiting(submission: Pick<CreatorSubmission, "state">): boolean {
  return OPEN_STATES.has(submission.state);
}

export function canTakeBack(submission: Pick<CreatorSubmission, "state">): boolean {
  return isWaiting(submission) && submission.state !== "pulled";
}

/** The check runs on the server and ends by itself within a minute or so. */
export function stillChecking(submission: CreatorSubmission): boolean {
  return submission.state === "waiting" && submission.checksStatus === "waiting";
}

function clock(iso: string): string {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ""
    : date.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
}

export interface SubmissionWords {
  text: string;
  /** Reasons and warnings, one line each. */
  details: string[];
  problem: boolean;
}

/** Where something that was sent is now, in one sentence. */
export function submissionWords(submission: CreatorSubmission): SubmissionWords {
  const warnings = submission.checksWarnings;
  if (submission.checksStatus === "failed") {
    return {
      text: "The check found a problem. Nothing went live.",
      details: [...submission.checksReasons, ...warnings],
      problem: true,
    };
  }
  switch (submission.state) {
    case "waiting":
      return stillChecking(submission)
        ? { text: "Redline is checking the file.", details: [], problem: false }
        : { text: "Waiting for review.", details: warnings, problem: false };
    case "queued":
    case "pulled":
      return { text: "Waiting for review.", details: warnings, problem: false };
    case "hold": {
      const at = submission.holdUntil ? clock(submission.holdUntil) : "";
      return {
        text: at ? `The check passed. It goes live at ${at}.` : "The check passed. It goes live soon.",
        details: warnings,
        problem: false,
      };
    }
    case "approved":
      return { text: "It is live.", details: warnings, problem: false };
    case "rejected":
      return {
        text: "It was not accepted.",
        details: submission.decisionReason ? [submission.decisionReason] : [],
        problem: true,
      };
    case "cancelled":
      return { text: "You took it back.", details: [], problem: false };
  }
}

/** Newest first: what still waits, for one mod or for all of them. */
export function waitingSubmissions(
  submissions: readonly CreatorSubmission[],
  modId?: string,
): CreatorSubmission[] {
  return submissions
    .filter((item) => isWaiting(item) && (modId === undefined || item.listingId === modId))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}
