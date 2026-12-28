import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronUp,
  Copy,
  FileText,
  Film,
  ImagePlus,
  TriangleAlert,
  Users,
  X,
} from "lucide-react";
import type {
  DraftAttachment,
  InstalledModInfo,
  PickAttachmentsResult,
  PlayerAccount,
  PreparedLogSummary,
  ReportSubject,
  SimilarBugReport,
  SimilarReportsTarget,
  SubmitBugReportInput,
  SubmitBugReportResult,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import {
  HumanCheck,
  SectionTitle,
  humanCheckGate,
  humanCheckRefusedNotice,
  useHumanCheck,
} from "@/parts/blocks";
import {
  Button,
  Field,
  IconButton,
  Segmented,
  Select,
  TextArea,
  TextField,
  TickBox,
  type SegmentedOption,
  type SelectOption,
} from "@/parts/controls";
import {
  DISCORD_BUG_REPORTS_URL,
  GAME_BUG_REDIRECT_TEXT,
  MAX_DRAFT_CLIPS,
  MAX_DRAFT_IMAGES,
  NO_MOD_GAME_BUG_ID,
  REDLINE_SUBJECT_ID,
  REPORT_DESCRIPTION_MAX,
  REPORT_DISCORD_MAX,
  REPORT_STEPS_MAX,
  REPORT_TITLE_MAX,
  SUGGESTION_SUBJECT_ID,
  buildModPickerOptions,
  buildSubmitBugReportInput,
  copyTextToClipboard,
  formatBytes,
  formatCount,
  formatRedactionSummary,
  formatReportStatusLabel,
  formatRetryAfter,
  hasReportFormErrors,
  parseGameBuild,
  resolveDefaultLogAttachments,
  resolveDefaultModVersion,
  resolveModTitle,
  resolveSubjectFromSelection,
  totalRedactions,
  hasUnsavedReportText,
  validateReportForm,
  type ReportFormErrors,
} from "./reports-logic";

export interface ReportFormPageProps {
  listings: CatalogueListing[];
  installedMods: InstalledModInfo[];
  gameBuild: number | null;
  launcherVersion: string;
  initialModId: string | null;
  initialSubject?: ReportSubject;
  /** For a mod: whether the form starts as a bug report or as a suggestion. */
  initialKind?: ModReportKind;
  onBack: () => void;
  /** Tells the app whether the form holds typed text or attachments, so a link never discards them. */
  onDirtyChange?: (dirty: boolean) => void;
  onFindSimilar: (
    target: SimilarReportsTarget,
    query: string,
  ) => Promise<SimilarBugReport[]>;
  onOpenSimilarReport: (reportId: string) => void;
  onPickAttachments: (kind: "image" | "clip") => Promise<PickAttachmentsResult>;
  onRemoveDraftAttachment: (id: string) => Promise<DraftAttachment[]>;
  onClearDraftAttachments: () => Promise<void>;
  onPrepareRecentLog: () => Promise<PreparedLogSummary>;
  onPrepareLauncherLog: () => Promise<PreparedLogSummary>;
  onSubmit: (input: SubmitBugReportInput) => Promise<SubmitBugReportResult>;
  /** True where there is no real window (a plain browser): the quick check passes without a frame. */
  humanCheckStandIn?: boolean;
  /** Signed-in Discord player account, if any; enables optional name display (off by default). */
  signedInAccount?: PlayerAccount | null;
  onDone: (result: {
    outcome: "submitted" | "queued";
    id: string;
    subject: ReportSubject;
    modId: string | null;
    isSuggestion: boolean;
  }) => void;
}

type ModReportKind = "bug" | "suggestion";

const MOD_REPORT_KINDS: SegmentedOption[] = [
  { id: "bug", label: "Bug" },
  { id: "suggestion", label: "Suggestion" },
];

type SubmitNotice = {
  title: string;
  detail: string;
};

export function ReportFormPage({
  listings,
  installedMods,
  gameBuild,
  launcherVersion,
  initialModId,
  initialSubject = "mod",
  initialKind = "bug",
  onBack,
  onDirtyChange,
  onFindSimilar,
  onOpenSimilarReport,
  onPickAttachments,
  onRemoveDraftAttachment,
  onClearDraftAttachments,
  onPrepareRecentLog,
  onPrepareLauncherLog,
  onSubmit,
  humanCheckStandIn = false,
  signedInAccount = null,
  onDone,
}: ReportFormPageProps) {
  const humanCheck = useHumanCheck({ standIn: humanCheckStandIn });
  const effectiveInitialSelection =
    initialSubject === "launcher"
      ? REDLINE_SUBJECT_ID
      : initialSubject === "suggestion"
        ? SUGGESTION_SUBJECT_ID
        : initialModId;

  const modPickerOptions = useMemo<SelectOption[]>(() => {
    const base = buildModPickerOptions(listings, installedMods);
    if (
      effectiveInitialSelection &&
      effectiveInitialSelection !== NO_MOD_GAME_BUG_ID &&
      effectiveInitialSelection !== REDLINE_SUBJECT_ID &&
      effectiveInitialSelection !== SUGGESTION_SUBJECT_ID &&
      !base.some((option) => option.id === effectiveInitialSelection)
    ) {
      return [
        {
          id: effectiveInitialSelection,
          label: resolveModTitle(
            effectiveInitialSelection,
            listings,
            installedMods,
          ),
        },
        ...base.map(({ id, label }) => ({ id, label })),
      ];
    }
    return base.map(({ id, label }) => ({ id, label }));
  }, [listings, installedMods, effectiveInitialSelection]);

  const [selectedModId, setSelectedModId] = useState<string | null>(
    effectiveInitialSelection,
  );
  const [version, setVersion] = useState<string>(() =>
    effectiveInitialSelection &&
    effectiveInitialSelection !== NO_MOD_GAME_BUG_ID &&
    effectiveInitialSelection !== REDLINE_SUBJECT_ID &&
    effectiveInitialSelection !== SUGGESTION_SUBJECT_ID
      ? (resolveDefaultModVersion(
          effectiveInitialSelection,
          listings,
          installedMods,
        ) ?? "")
      : "",
  );
  const [gameBuildInput, setGameBuildInput] = useState<string>(
    gameBuild !== null ? String(gameBuild) : "",
  );
  const [modReportKind, setModReportKind] = useState<ModReportKind>(initialKind);
  const [title, setTitle] = useState("");
  const [description, setDescription] = useState("");
  const [steps, setSteps] = useState("");
  const [notWorkingOnBuild, setNotWorkingOnBuild] = useState(false);
  const [reporterDiscord, setReporterDiscord] = useState("");
  const [showAuthorName, setShowAuthorName] = useState(false);
  const [errors, setErrors] = useState<ReportFormErrors>({});

  const [similarReports, setSimilarReports] = useState<SimilarBugReport[]>([]);
  const [similarLoading, setSimilarLoading] = useState(false);
  const similarSeqRef = useRef(0);

  const [attachments, setAttachments] = useState<DraftAttachment[]>([]);
  const [pickingKind, setPickingKind] = useState<"image" | "clip" | null>(null);
  const [attachmentError, setAttachmentError] = useState<string | null>(null);

  const [logSummary, setLogSummary] = useState<PreparedLogSummary | null>(null);
  const [logLoading, setLogLoading] = useState(true);
  const [attachLog, setAttachLog] = useState(false);
  const [showLogPreview, setShowLogPreview] = useState(false);

  const [launcherLogSummary, setLauncherLogSummary] =
    useState<PreparedLogSummary | null>(null);
  const [launcherLogLoading, setLauncherLogLoading] = useState(true);
  const [attachLauncherLog, setAttachLauncherLog] = useState(false);
  const [showLauncherLogPreview, setShowLauncherLogPreview] = useState(false);

  const [submitting, setSubmitting] = useState(false);
  const [submitNotice, setSubmitNotice] = useState<SubmitNotice | null>(null);
  const [copiedDiscord, setCopiedDiscord] = useState(false);

  const dirty = hasUnsavedReportText({
    title,
    description,
    steps,
    reporterDiscord,
    attachmentCount: attachments.length,
  });
  useEffect(() => {
    onDirtyChange?.(dirty);
    return () => onDirtyChange?.(false);
  }, [dirty, onDirtyChange]);

  const isGameBug = selectedModId === NO_MOD_GAME_BUG_ID;
  const isLauncher = selectedModId === REDLINE_SUBJECT_ID;
  const isGeneralSuggestion = selectedModId === SUGGESTION_SUBJECT_ID;
  const currentSubject: ReportSubject =
    resolveSubjectFromSelection(selectedModId);
  const isModSubject = selectedModId !== null && !isGameBug && currentSubject === "mod";
  const isModSuggestion = isModSubject && modReportKind === "suggestion";
  const isSuggestion = isGeneralSuggestion || isModSuggestion;

  // Keep latest callbacks and subject in refs so parent re-renders never cancel the
  // similar-report debounce timer or re-run log preparation.
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onPrepareRecentLogRef = useRef(onPrepareRecentLog);
  onPrepareRecentLogRef.current = onPrepareRecentLog;
  const onPrepareLauncherLogRef = useRef(onPrepareLauncherLog);
  onPrepareLauncherLogRef.current = onPrepareLauncherLog;
  const onFindSimilarRef = useRef(onFindSimilar);
  onFindSimilarRef.current = onFindSimilar;
  const currentSubjectRef = useRef<ReportSubject>(currentSubject);
  currentSubjectRef.current = currentSubject;
  const userTouchedGameLogRef = useRef(false);
  const userTouchedLauncherLogRef = useRef(false);

  useEffect(() => {
    if (gameBuild !== null) {
      setGameBuildInput(String(gameBuild));
    }
  }, [gameBuild]);

  useEffect(() => {
    if (!copiedDiscord) return;
    const timer = window.setTimeout(() => setCopiedDiscord(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedDiscord]);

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
      onBackRef.current();
    }

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLogLoading(true);
    setLauncherLogLoading(true);

    void onPrepareRecentLogRef
      .current()
      .then((summary) => {
        if (cancelled) return;
        setLogSummary(summary);
        if (!userTouchedGameLogRef.current) {
          const defaults = resolveDefaultLogAttachments(
            currentSubjectRef.current,
            summary.available,
            false,
          );
          setAttachLog(defaults.attachLog);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setLogSummary(null);
        if (!userTouchedGameLogRef.current) setAttachLog(false);
      })
      .finally(() => {
        if (!cancelled) setLogLoading(false);
      });

    void onPrepareLauncherLogRef
      .current()
      .then((summary) => {
        if (cancelled) return;
        setLauncherLogSummary(summary);
        if (!userTouchedLauncherLogRef.current) {
          const defaults = resolveDefaultLogAttachments(
            currentSubjectRef.current,
            false,
            summary.available,
          );
          setAttachLauncherLog(defaults.attachLauncherLog);
        }
      })
      .catch(() => {
        if (cancelled) return;
        setLauncherLogSummary(null);
        if (!userTouchedLauncherLogRef.current) setAttachLauncherLog(false);
      })
      .finally(() => {
        if (!cancelled) setLauncherLogLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const trimmed = title.trim();
    if (!selectedModId || isGameBug || isGeneralSuggestion || trimmed.length < 2) {
      setSimilarReports([]);
      setSimilarLoading(false);
      return;
    }

    const target: SimilarReportsTarget =
      selectedModId === REDLINE_SUBJECT_ID
        ? { subject: "launcher" }
        : { subject: "mod", modId: selectedModId };

    const requestSeq = similarSeqRef.current + 1;
    similarSeqRef.current = requestSeq;

    const timer = window.setTimeout(() => {
      setSimilarLoading(true);
      void onFindSimilarRef
        .current(target, trimmed)
        .then((matches) => {
          if (similarSeqRef.current !== requestSeq) return;
          setSimilarReports(matches);
        })
        .catch(() => {
          if (similarSeqRef.current !== requestSeq) return;
          setSimilarReports([]);
        })
        .finally(() => {
          if (similarSeqRef.current === requestSeq) {
            setSimilarLoading(false);
          }
        });
    }, 350);

    return () => window.clearTimeout(timer);
  }, [selectedModId, isGameBug, isGeneralSuggestion, title]);

  const imageCount = attachments.filter((att) => att.kind === "image").length;
  const clipCount = attachments.filter((att) => att.kind === "clip").length;

  function handleModChange(nextId: string) {
    const prevSubject: ReportSubject =
      resolveSubjectFromSelection(selectedModId);
    const nextSubject: ReportSubject = resolveSubjectFromSelection(nextId);

    setSelectedModId(nextId);
    setSubmitNotice(null);
    setErrors((prev) => ({ ...prev, modId: undefined, gameBuild: undefined }));

    if (nextId === NO_MOD_GAME_BUG_ID) {
      setSimilarReports([]);
      return;
    }

    if (nextSubject === "suggestion") {
      setNotWorkingOnBuild(false);
      setVersion("");
      setSteps("");
    } else if (nextSubject === "launcher") {
      setNotWorkingOnBuild(false);
      setVersion("");
    } else {
      const defaultVersion = resolveDefaultModVersion(
        nextId,
        listings,
        installedMods,
      );
      setVersion(defaultVersion ?? "");
      // Someone who came to suggest something still wants to after picking the mod.
      if (prevSubject === "suggestion") setModReportKind("suggestion");
    }

    // Switching between Redline and a mod applies D19's default log ticks.
    if (prevSubject !== nextSubject || selectedModId === null) {
      userTouchedGameLogRef.current = false;
      userTouchedLauncherLogRef.current = false;
      const defaults = resolveDefaultLogAttachments(
        nextSubject,
        Boolean(logSummary?.available),
        Boolean(launcherLogSummary?.available),
      );
      setAttachLog(defaults.attachLog);
      setAttachLauncherLog(defaults.attachLauncherLog);
    }
  }

  async function handleCopyDiscordUrl() {
    const ok = await copyTextToClipboard(DISCORD_BUG_REPORTS_URL);
    if (ok) {
      setCopiedDiscord(true);
    }
  }

  async function handlePickAttachments(kind: "image" | "clip") {
    if (pickingKind !== null) return;
    setPickingKind(kind);
    setAttachmentError(null);
    try {
      const result = await onPickAttachments(kind);
      setAttachments(result.attachments);
      setAttachmentError(result.rejectedReason);
    } catch {
      setAttachmentError("Could not attach the selected file.");
    } finally {
      setPickingKind(null);
    }
  }

  async function handleRemoveAttachment(id: string) {
    setAttachmentError(null);
    try {
      const remaining = await onRemoveDraftAttachment(id);
      setAttachments(remaining);
    } catch {
      setAttachmentError("Could not remove that attachment.");
    }
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || isGameBug) return;

    const validationErrors = validateReportForm({
      modId: selectedModId,
      gameBuildInput,
      title,
      description,
      steps,
      reporterDiscord,
      isSuggestion: isModSuggestion,
    });

    if (hasReportFormErrors(validationErrors)) {
      setErrors(validationErrors);
      const messages = Object.values(validationErrors).filter(
        (msg): msg is string => typeof msg === "string" && msg.length > 0,
      );
      setSubmitNotice({
        title: "Check the required fields",
        detail: messages.join(" "),
      });
      const firstErrorElementId = validationErrors.gameBuild
        ? "report-game-build"
        : validationErrors.title
          ? "report-title"
          : validationErrors.description
            ? "report-description"
            : validationErrors.steps
              ? "report-steps"
              : validationErrors.reporterDiscord
                ? "report-discord"
                : null;
      if (firstErrorElementId && typeof document !== "undefined") {
        const el = document.getElementById(firstErrorElementId);
        if (el) {
          el.scrollIntoView({ behavior: "smooth", block: "center" });
          el.focus();
        }
      }
      return;
    }

    const parsedBuild = parseGameBuild(gameBuildInput);
    if (
      !selectedModId ||
      (!isLauncher && !isGeneralSuggestion && parsedBuild === null)
    ) {
      setSubmitNotice({
        title: "Check the required fields",
        detail: "Choose a mod and a valid game build number before sending.",
      });
      return;
    }

    // The quick check: no token yet means wait (an amber notice, the button stays pressable). A
    // check that could not load sends without one, so a report can still be saved for later when
    // the server cannot be reached; a server that does want the check says so below.
    const gate = humanCheckGate(humanCheck.state, true);
    if (gate.action === "blocked") {
      setSubmitNotice({ title: gate.title, detail: gate.detail });
      return;
    }

    setErrors({});
    setSubmitNotice(null);
    setSubmitting(true);

    const payload = buildSubmitBugReportInput({
      selectedModId,
      version,
      launcherVersion,
      gameBuildInput,
      title,
      description,
      steps,
      reporterDiscord,
      notWorkingOnBuild,
      attachmentIds: attachments.map((att) => att.id),
      attachLog: Boolean(logSummary?.available && attachLog),
      attachLauncherLog: Boolean(
        launcherLogSummary?.available && attachLauncherLog,
      ),
      showAuthorName: signedInAccount ? showAuthorName : undefined,
      isSuggestion: isModSuggestion,
    });

    try {
      const result = await onSubmit({ ...payload, turnstileToken: gate.token });

      if (result.outcome === "submitted") {
        await onClearDraftAttachments().catch(() => undefined);
        onDone({
          outcome: "submitted",
          id: result.id,
          subject: payload.subject,
          modId: payload.modId,
          isSuggestion,
        });
        return;
      }

      if (result.outcome === "queued") {
        await onClearDraftAttachments().catch(() => undefined);
        onDone({
          outcome: "queued",
          id: result.queueId,
          subject: payload.subject,
          modId: payload.modId,
          isSuggestion,
        });
        return;
      }

      if (result.outcome === "turnstileRequired") {
        setSubmitNotice(humanCheckRefusedNotice(humanCheck.state, "draft"));
        return;
      }

      if (result.outcome === "rateLimited") {
        setSubmitNotice({
          title: "Too many reports",
          detail: `${result.message} ${formatRetryAfter(result.retryAfterSecs)}`,
        });
        return;
      }

      setSubmitNotice({
        title: isSuggestion ? "Could not send suggestion" : "Could not send report",
        detail: result.requestId
          ? `${result.message} (Reference: ${result.requestId})`
          : result.message ||
            (isSuggestion
              ? "Could not send your suggestion. Your draft is still here."
              : "Could not send your report. Your draft is still here."),
      });
    } catch (err) {
      const detail =
        typeof err === "string" && err.trim().length > 0
          ? err
          : err instanceof Error && err.message.trim().length > 0
            ? err.message
            : "Something went wrong while sending. Your draft is still here.";
      setSubmitNotice({
        title: isSuggestion ? "Could not send suggestion" : "Could not send report",
        detail,
      });
    } finally {
      // A token works once: whatever happened, ask the check for a fresh one.
      humanCheck.resetToken();
      setSubmitting(false);
    }
  }

  const redactionItems = logSummary
    ? formatRedactionSummary(logSummary.redactions)
    : [];
  const redactionTotal = logSummary
    ? totalRedactions(logSummary.redactions)
    : 0;

  const launcherRedactionItems = launcherLogSummary
    ? formatRedactionSummary(launcherLogSummary.redactions)
    : [];
  const launcherRedactionTotal = launcherLogSummary
    ? totalRedactions(launcherLogSummary.redactions)
    : 0;

  function renderGameLogBlock() {
    if (logLoading) {
      return (
        <p className="text-small text-second">Checking recent game log</p>
      );
    }
    if (!logSummary?.available) {
      return (
        <p className="text-small text-second">
          No recent game log found on this PC.
        </p>
      );
    }
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-line bg-raised p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TickBox
            checked={attachLog}
            onChange={(next) => {
              userTouchedGameLogRef.current = true;
              setAttachLog(next);
            }}
            label={`Attach game log (${logSummary.fileName ?? "Player.log"}, ${formatBytes(logSummary.sizeBytes)})`}
          />
          <Button
            type="button"
            variant="plain"
            icon={showLogPreview ? ChevronUp : ChevronDown}
            onClick={() => setShowLogPreview((prev) => !prev)}
          >
            Preview scrubbed log
          </Button>
        </div>

        <p className="text-small text-second">
          {isLauncher
            ? "Private to the admin."
            : "Private to the mod's creator and the admin."}
          {logSummary.truncated ? " Trimmed to the latest 2 MB." : ""}
        </p>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-small text-second">
          <span className="inline-flex items-center gap-1.5 text-text">
            <FileText className="size-3.5 text-second" aria-hidden="true" />
            <span>Scrubbed ({redactionTotal}):</span>
          </span>
          {redactionItems.map((item) => (
            <span key={item.key} className="numeral">
              {item.label} ({item.count})
            </span>
          ))}
        </div>

        {showLogPreview && (
          <pre className="max-h-64 overflow-y-auto rounded-lg border border-line bg-window p-3 font-mono text-small whitespace-pre-wrap break-all text-second">
            {logSummary.previewText || "(Empty log)"}
          </pre>
        )}
      </div>
    );
  }

  function renderLauncherLogBlock() {
    if (launcherLogLoading) {
      return <p className="text-small text-second">Checking Redline log</p>;
    }
    if (!launcherLogSummary?.available) {
      return (
        <p className="text-small text-second">
          No Redline log found on this PC yet.
        </p>
      );
    }
    return (
      <div className="flex flex-col gap-3 rounded-xl border border-line bg-raised p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <TickBox
            checked={attachLauncherLog}
            onChange={(next) => {
              userTouchedLauncherLogRef.current = true;
              setAttachLauncherLog(next);
            }}
            label={`Attach Redline log (${launcherLogSummary.fileName ?? "redline.log"}, ${formatBytes(launcherLogSummary.sizeBytes)})`}
          />
          <Button
            type="button"
            variant="plain"
            icon={showLauncherLogPreview ? ChevronUp : ChevronDown}
            onClick={() => setShowLauncherLogPreview((prev) => !prev)}
          >
            Preview scrubbed log
          </Button>
        </div>

        <p className="text-small text-second">
          Private to the admin. Written without your profile path, addresses, or
          report text.
          {launcherLogSummary.truncated ? " Trimmed to the latest 2 MB." : ""}
        </p>

        <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-small text-second">
          <span className="inline-flex items-center gap-1.5 text-text">
            <FileText className="size-3.5 text-second" aria-hidden="true" />
            <span>Scrubbed ({launcherRedactionTotal}):</span>
          </span>
          {launcherRedactionItems.map((item) => (
            <span key={item.key} className="numeral">
              {item.label} ({item.count})
            </span>
          ))}
        </div>

        {showLauncherLogPreview && (
          <pre className="max-h-64 overflow-y-auto rounded-lg border border-line bg-window p-3 font-mono text-small whitespace-pre-wrap break-all text-second">
            {launcherLogSummary.previewText || "(Empty log)"}
          </pre>
        )}
      </div>
    );
  }

  return (
    <div className="mx-auto flex w-full max-w-[760px] flex-col gap-6 pt-3 pb-16">
      <header className="rounded-2xl border border-line bg-card p-5">
        <div className="flex items-center gap-3">
          <IconButton icon={ChevronLeft} label="Back" onClick={onBack} />
          <div className="flex flex-col gap-1">
            <h1 className="headline text-section leading-none text-text">
              {isSuggestion ? "Your suggestion" : "New report"}
            </h1>
            <p className="text-small text-second">
              {isSuggestion
                ? "Anonymous public suggestion. No sign-in required."
                : "Anonymous public bug report. No sign-in required."}
            </p>
          </div>
        </div>
      </header>

      <form
        onSubmit={handleSubmit}
        noValidate
        className="flex flex-col gap-6 rounded-2xl border border-line bg-card p-6"
      >
        <Field label="Mod, Redline or general suggestion" required error={errors.modId}>
          <Select
            label="Mod, Redline or general suggestion"
            options={modPickerOptions}
            value={selectedModId}
            onChange={handleModChange}
            placeholder="Choose a mod, Redline or a general suggestion"
            required
          />
        </Field>

        {isGameBug ? (
          <div className="flex flex-col gap-3 rounded-xl border border-line bg-raised p-4">
            <p className="text-body text-text">{GAME_BUG_REDIRECT_TEXT}</p>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-card px-3 py-2">
              <code className="min-w-0 flex-1 text-small break-all text-second select-all">
                {DISCORD_BUG_REPORTS_URL}
              </code>
              <Button
                variant="plain"
                icon={copiedDiscord ? Check : Copy}
                onClick={handleCopyDiscordUrl}
                type="button"
              >
                {copiedDiscord ? "Copied" : "Copy link"}
              </Button>
            </div>
          </div>
        ) : selectedModId ? (
          <>
              {isModSubject && (
                <Field label="Is it a bug or a suggestion?">
                  <div className="flex">
                    <Segmented
                      label="Bug or suggestion"
                      options={MOD_REPORT_KINDS}
                      value={modReportKind}
                      onChange={(next) =>
                        setModReportKind(next === "suggestion" ? "suggestion" : "bug")
                      }
                    />
                  </div>
                </Field>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {isLauncher || isGeneralSuggestion ? (
                  <Field label="Redline version">
                    <div className="flex h-(--button-height) items-center rounded-lg border border-line bg-raised px-3 text-body text-text">
                      <span className="numeral">{launcherVersion}</span>
                    </div>
                  </Field>
                ) : (
                  <Field label="Mod version" htmlFor="report-mod-version">
                    <TextField
                      id="report-mod-version"
                      value={version}
                      onChange={setVersion}
                      placeholder="e.g. 2.2.1"
                      maxLength={48}
                    />
                  </Field>
                )}

                {isGeneralSuggestion || (isSuggestion && gameBuild !== null) ? null : gameBuild !==
                  null ? (
                  <Field label="Game build">
                    <div className="flex h-(--button-height) items-center rounded-lg border border-line bg-raised px-3 text-body text-text">
                      <span className="numeral">{gameBuild}</span>
                    </div>
                  </Field>
                ) : (
                  <Field
                    label="Game build"
                    required={!isLauncher}
                    htmlFor="report-game-build"
                    error={errors.gameBuild}
                  >
                    <TextField
                      id="report-game-build"
                      value={gameBuildInput}
                      onChange={(next) => {
                        setGameBuildInput(next);
                        if (errors.gameBuild) {
                          setErrors((prev) => ({
                            ...prev,
                            gameBuild: undefined,
                          }));
                        }
                      }}
                      inputMode="numeric"
                      placeholder={
                        isLauncher ? "Optional (e.g. 27174492)" : "e.g. 27174492"
                      }
                    />
                  </Field>
                )}
              </div>

              <div className="flex flex-col gap-3">
                <Field
                  label="Title"
                  required
                  htmlFor="report-title"
                  error={errors.title}
                >
                  <TextField
                    id="report-title"
                    value={title}
                    onChange={(next) => {
                      setTitle(next);
                      if (errors.title) {
                        setErrors((prev) => ({ ...prev, title: undefined }));
                      }
                    }}
                    placeholder={
                      isSuggestion
                        ? "What would you like to see?"
                        : "Short summary of the bug"
                    }
                    maxLength={REPORT_TITLE_MAX}
                  />
                </Field>

                {(similarLoading || similarReports.length > 0) && (
                  <div className="flex flex-col gap-2 rounded-xl border border-line bg-raised p-3.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="headline text-label leading-none tracking-label text-second">
                        Similar reports
                      </span>
                      {similarLoading && (
                        <span className="text-small text-second">
                          Checking
                        </span>
                      )}
                    </div>

                    {similarReports.length > 0 && (
                      <div className="flex flex-col gap-1.5">
                        {similarReports.map((match) => (
                          <button
                            key={match.id}
                            type="button"
                            onClick={() => onOpenSimilarReport(match.id)}
                            className="flex w-full cursor-pointer items-center justify-between gap-3 rounded-lg border border-line bg-card px-3 py-2 text-left transition-colors duration-(--time-state) hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
                          >
                            <span className="min-w-0 flex-1 truncate text-body text-text">
                              {match.title}
                            </span>
                            <span className="flex shrink-0 items-center gap-3 text-small text-second">
                              <span>
                                {formatReportStatusLabel({
                                  status: match.status,
                                  knownKind: null,
                                  fixedInVersion: null,
                                })}
                              </span>
                              <span className="inline-flex items-center gap-1">
                                <Users className="size-3.5" aria-hidden="true" />
                                <span className="numeral">
                                  {formatCount(match.meTooCount)}
                                </span>
                              </span>
                            </span>
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </div>

              <Field
                label={isSuggestion ? "Tell us more" : "Description"}
                required
                htmlFor="report-description"
                error={errors.description}
              >
                <TextArea
                  id="report-description"
                  value={description}
                  onChange={(next) => {
                    setDescription(next);
                    if (errors.description) {
                      setErrors((prev) => ({
                        ...prev,
                        description: undefined,
                      }));
                    }
                  }}
                  placeholder={
                    isSuggestion
                      ? "Describe your idea and how it would help."
                      : "What happened, and what did you expect instead?"
                  }
                  rows={5}
                  maxLength={REPORT_DESCRIPTION_MAX}
                />
              </Field>

              {!isSuggestion && (
                <Field
                  label="Steps to reproduce"
                  htmlFor="report-steps"
                  error={errors.steps}
                >
                  <TextArea
                    id="report-steps"
                    value={steps}
                    onChange={(next) => {
                      setSteps(next);
                      if (errors.steps) {
                        setErrors((prev) => ({ ...prev, steps: undefined }));
                      }
                    }}
                    placeholder="1. Start a match..."
                    rows={4}
                    maxLength={REPORT_STEPS_MAX}
                  />
                </Field>
              )}

              {!isLauncher && !isSuggestion && (
                <TickBox
                  checked={notWorkingOnBuild}
                  onChange={setNotWorkingOnBuild}
                  label="Not working on this game build"
                />
              )}

              {signedInAccount ? (
                <div className="flex flex-col gap-1.5 rounded-xl border border-line bg-raised/60 p-3.5">
                  <TickBox
                    checked={showAuthorName}
                    onChange={setShowAuthorName}
                    label="Show my Discord name on this report"
                  />
                  <p className="pl-6 text-small text-second">
                    Off by default — your report stays anonymous on the public board, and you can
                    still edit it while it&apos;s open.
                  </p>
                </div>
              ) : null}

              <Field
                label="Discord handle"
                htmlFor="report-discord"
                error={errors.reporterDiscord}
              >
                <TextField
                  id="report-discord"
                  value={reporterDiscord}
                  onChange={(next) => {
                    setReporterDiscord(next);
                    if (errors.reporterDiscord) {
                      setErrors((prev) => ({
                        ...prev,
                        reporterDiscord: undefined,
                      }));
                    }
                  }}
                  placeholder="username"
                  maxLength={REPORT_DISCORD_MAX}
                />
              </Field>

              <div className="flex flex-col gap-3 border-t border-line pt-5">
                <SectionTitle>Attachments</SectionTitle>
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    variant="plain"
                    icon={ImagePlus}
                    onClick={() => handlePickAttachments("image")}
                    disabled={
                      pickingKind !== null || imageCount >= MAX_DRAFT_IMAGES
                    }
                  >
                    {`Add screenshots (${imageCount}/${MAX_DRAFT_IMAGES})`}
                  </Button>
                  <Button
                    type="button"
                    variant="plain"
                    icon={Film}
                    onClick={() => handlePickAttachments("clip")}
                    disabled={
                      pickingKind !== null || clipCount >= MAX_DRAFT_CLIPS
                    }
                  >
                    {`Add clip (${clipCount}/${MAX_DRAFT_CLIPS})`}
                  </Button>
                </div>

                <p className="text-small text-second">
                  PNG, JPEG, or WebP up to 5 MB each. One MP4 or WebM clip up to
                  15 MB. Public on the board.
                </p>

                {attachmentError && (
                  <div
                    role="alert"
                    className="flex items-start gap-2 rounded-lg border border-line bg-raised px-3 py-2 text-small text-text"
                  >
                    <TriangleAlert
                      className="mt-0.5 size-4 shrink-0 text-amber"
                      aria-hidden="true"
                    />
                    <span>{attachmentError}</span>
                  </div>
                )}

                {attachments.length > 0 && (
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {attachments.map((att) => (
                      <div
                        key={att.id}
                        className="flex items-center gap-3 rounded-xl border border-line bg-raised p-2.5"
                      >
                        {att.kind === "image" && att.previewDataUrl ? (
                          <img
                            src={att.previewDataUrl}
                            alt={att.fileName}
                            className="h-12 w-20 shrink-0 rounded-md border border-line bg-window object-cover"
                          />
                        ) : (
                          <span className="inline-flex h-12 w-12 shrink-0 items-center justify-center rounded-md border border-line bg-card text-second">
                            <Film className="size-4" aria-hidden="true" />
                          </span>
                        )}

                        <div className="min-w-0 flex-1">
                          <p className="truncate text-small text-text">
                            {att.fileName}
                          </p>
                          <p className="numeral text-small text-second">
                            {formatBytes(att.sizeBytes)}
                          </p>
                        </div>

                        <IconButton
                          icon={X}
                          label={`Remove ${att.fileName}`}
                          onClick={() => handleRemoveAttachment(att.id)}
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {!isSuggestion && (
                <div className="flex flex-col gap-3 border-t border-line pt-5">
                  <SectionTitle>Logs</SectionTitle>
                  {isLauncher ? (
                    <>
                      {renderLauncherLogBlock()}
                      {renderGameLogBlock()}
                    </>
                  ) : (
                    <>
                      {renderGameLogBlock()}
                      {renderLauncherLogBlock()}
                    </>
                  )}
                </div>
              )}

              <HumanCheck check={humanCheck} />

              {submitNotice && (
                <div
                  role="alert"
                  className="flex items-start gap-2.5 rounded-xl border border-line bg-raised p-4"
                >
                  <TriangleAlert
                    className="mt-0.5 size-4 shrink-0 text-amber"
                    aria-hidden="true"
                  />
                  <div className="flex flex-col gap-1">
                    <p className="text-body font-medium text-text">
                      {submitNotice.title}
                    </p>
                    <p className="text-small whitespace-pre-wrap break-words text-second">
                      {submitNotice.detail}
                    </p>
                  </div>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 border-t border-line pt-4">
                <Button
                  type="button"
                  variant="plain"
                  onClick={onBack}
                  disabled={submitting}
                >
                  Cancel
                </Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={submitting || !selectedModId}
                >
                  {submitting
                    ? "Sending"
                    : isSuggestion
                      ? "Send suggestion"
                      : "Submit report"}
                </Button>
              </div>
          </>
        ) : (
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
            <p className="text-small text-second">
              Choose a mod, Redline or a general suggestion above to fill in your report, or
              pick No mod (game bug).
            </p>
            <Button type="button" variant="plain" onClick={onBack}>
              Cancel
            </Button>
          </div>
        )}
      </form>
    </div>
  );
}
