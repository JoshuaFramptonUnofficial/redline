// The pure rules of a creator's tools on one bug report.
import type { CreatorReport, CreatorReportResolution, ReportStatusChange } from "@/bridge/creator";
import type { BugReport } from "@/bridge/types";
import type { SelectOption } from "@/parts/controls";

export const MIN_REPLY = 3;
export const MAX_REPLY = 4000;
export const MAX_REASON = 300;
export const NO_VERSION = "none";

/** Every state a creator can give a report: one choice, though the server keeps two facts. */
export type ReportChoice = "open" | "accepted" | "wont_fix" | "fixed" | CreatorReportResolution;

export const REPORT_CHOICES: (SelectOption & { id: ReportChoice })[] = [
  { id: "open", label: "Open" },
  { id: "accepted", label: "Known" },
  { id: "wont_fix", label: "Won't fix" },
  { id: "fixed", label: "Fixed" },
  { id: "not_a_bug", label: "Closed, not a bug" },
  { id: "duplicate", label: "Closed, duplicate" },
];

export function isReportChoice(id: string): id is ReportChoice {
  return REPORT_CHOICES.some((choice) => choice.id === id);
}

export function isClosing(choice: ReportChoice): choice is CreatorReportResolution {
  return choice === "not_a_bug" || choice === "duplicate";
}

export function currentChoice(
  report: Pick<CreatorReport, "status" | "knownKind" | "resolution">,
): ReportChoice {
  if (report.resolution) return report.resolution;
  if (report.status === "known") return report.knownKind ?? "accepted";
  return report.status;
}

export type ReportStep =
  | { kind: "status"; change: ReportStatusChange }
  | { kind: "resolution"; resolution: CreatorReportResolution | null; reason?: string };

export interface ReportDetails {
  fixedIn: string;
  reason: string;
}

/** What to send for a choice, or nothing when the report is like that already. */
export function reportSteps(
  report: Pick<
    CreatorReport,
    "status" | "knownKind" | "resolution" | "resolutionReason" | "fixedInVersion"
  >,
  choice: ReportChoice,
  { fixedIn, reason }: ReportDetails,
): ReportStep[] {
  if (isClosing(choice)) {
    const text = reason.trim();
    if (report.resolution === choice && (report.resolutionReason ?? "") === text) return [];
    return [{ kind: "resolution", resolution: choice, ...(text ? { reason: text } : {}) }];
  }
  const steps: ReportStep[] = [];
  // A report that was closed is not any more as soon as it gets another state.
  if (report.resolution) steps.push({ kind: "resolution", resolution: null });
  if (choice === "fixed") {
    const version = fixedIn === NO_VERSION ? null : fixedIn;
    if (report.status !== "fixed" || report.fixedInVersion !== version) {
      steps.push({
        kind: "status",
        change: { status: "fixed", ...(version ? { fixedInVersion: version } : {}) },
      });
    }
  } else if (choice === "open") {
    if (report.status !== "open") steps.push({ kind: "status", change: { status: "open" } });
  } else if (report.status !== "known" || report.knownKind !== choice) {
    steps.push({ kind: "status", change: { status: "known", knownKind: choice } });
  }
  return steps;
}

/** The page's own copy of the report, with what the creator just changed. */
export function mergeReport(shown: BugReport, changed: CreatorReport): BugReport {
  if (shown.id !== changed.id) return shown;
  return {
    ...shown,
    status: changed.status,
    knownKind: changed.knownKind,
    fixedInVersion: changed.fixedInVersion,
    isGameBug: changed.isGameBug,
    isSuggestion: changed.isSuggestion,
    creatorReply: changed.creatorReply,
    creatorReplyAt: changed.creatorReply
      ? (shown.creatorReplyAt ?? new Date().toISOString())
      : null,
    // A creator's answers don't carry the admin's reply; what is shown stays then.
    ...(changed.adminReply === undefined
      ? {}
      : { adminReply: changed.adminReply, adminReplyAt: changed.adminReplyAt ?? null }),
  };
}
