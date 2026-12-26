import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  Check,
  ChevronLeft,
  Download,
  Flag,
  ImageOff,
  Pencil,
  Trash2,
  TriangleAlert,
  Users,
} from "lucide-react";
import type {
  AttachmentPreviewResult,
  BugReport,
  ClipMediaResult,
  EditReportInput,
  FlagReportResult,
  PublicReportAttachment,
  SaveAttachmentResult,
} from "@/bridge/types";
import {
  ReportClipCard,
  ReportClipPlayerModal,
  ReportImageLightbox,
  SectionTitle,
  isPlayableSanitizedClip,
  shouldAutoLoadClipPoster,
  type ReportClipModalTarget,
  type ReportLightboxImage,
} from "@/parts/blocks";
import {
  Button,
  Confirm,
  Field,
  IconButton,
  TextArea,
  TextField,
  TickBox,
} from "@/parts/controls";
import {
  FLAG_REASON_MAX,
  REPORT_DESCRIPTION_MAX,
  REPORT_DESCRIPTION_MIN,
  REPORT_STEPS_MAX,
  REPORT_TITLE_MAX,
  REPORT_TITLE_MIN,
  formatBytes,
  formatCount,
  formatReportStatusLabel,
  formatRetryAfter,
  formatShortDate,
  resolveReportVersionLabel,
  validateFlagReason,
} from "./reports-logic";

export interface ReportDetailPageProps {
  report: BugReport;
  modTitle: string;
  alreadyMeToo: boolean;
  alreadyFlagged: boolean;
  onBack: () => void;
  onMeToo: (reportId: string) => Promise<void>;
  onFlag: (reportId: string, reason: string) => Promise<FlagReportResult>;
  onLoadAttachmentPreview: (
    attachmentId: string,
  ) => Promise<AttachmentPreviewResult | null>;
  onLoadAttachmentPoster: (
    attachmentId: string,
  ) => Promise<AttachmentPreviewResult | null>;
  onLoadClip: (attachmentId: string) => Promise<ClipMediaResult | null>;
  onSaveAttachment: (attachmentId: string) => Promise<SaveAttachmentResult>;
  onEditReport?: (reportId: string, patch: EditReportInput) => Promise<BugReport>;
  onDeleteReport?: (reportId: string) => Promise<void>;
  /** What the creator of the mod can do about this report. */
  creatorTools?: ReactNode;
}

type PreviewState =
  | { status: "loading" }
  | { status: "ready"; dataUrl: string }
  | { status: "unavailable" };

export function ReportDetailPage({
  report,
  modTitle,
  alreadyMeToo,
  alreadyFlagged,
  onBack,
  onMeToo,
  onFlag,
  onLoadAttachmentPreview,
  onLoadAttachmentPoster,
  onLoadClip,
  onSaveAttachment,
  onEditReport,
  onDeleteReport,
  creatorTools,
}: ReportDetailPageProps) {
  const [meTooBusy, setMeTooBusy] = useState(false);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const [editing, setEditing] = useState(false);
  const [editTitle, setEditTitle] = useState(report.title);
  const [editDescription, setEditDescription] = useState(report.description);
  const [editSteps, setEditSteps] = useState(report.steps);
  const [editIsSuggestion, setEditIsSuggestion] = useState(Boolean(report.isSuggestion));
  const [editShowAuthorName, setEditShowAuthorName] = useState(
    Boolean(report.authorDisplayName && report.authorDisplayName.trim().length > 0),
  );
  const [editError, setEditError] = useState<string | null>(null);
  const [editSaving, setEditSaving] = useState(false);

  const [withdrawOpen, setWithdrawOpen] = useState(false);
  const [withdrawBusy, setWithdrawBusy] = useState(false);
  const [withdrawError, setWithdrawError] = useState<string | null>(null);

  const [flagDialogOpen, setFlagDialogOpen] = useState(false);
  const [flagReason, setFlagReason] = useState("");
  const [flagError, setFlagError] = useState<string | null>(null);
  const [flagSubmitting, setFlagSubmitting] = useState(false);

  const [previews, setPreviews] = useState<Record<string, PreviewState>>({});
  const [posters, setPosters] = useState<Record<string, PreviewState>>({});
  const [lightboxIndex, setLightboxIndex] = useState<number | null>(null);
  const [playingClipId, setPlayingClipId] = useState<string | null>(null);
  const [savingId, setSavingId] = useState<string | null>(null);
  const [saveFeedback, setSaveFeedback] = useState<
    Record<string, { text: string; isError: boolean }>
  >({});

  const imageAttachments = useMemo(
    () => report.attachments.filter((att) => att.kind === "image"),
    [report.attachments],
  );

  const clipAttachments = useMemo(
    () => report.attachments.filter((att) => att.kind === "clip"),
    [report.attachments],
  );

  const imageAttachmentIdsKey = useMemo(
    () => imageAttachments.map((att) => att.id).join(","),
    [imageAttachments],
  );

  const posterClipIdsKey = useMemo(
    () =>
      clipAttachments
        .filter((att) => shouldAutoLoadClipPoster(att))
        .map((att) => att.id)
        .join(","),
    [clipAttachments],
  );

  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const onLoadAttachmentPreviewRef = useRef(onLoadAttachmentPreview);
  onLoadAttachmentPreviewRef.current = onLoadAttachmentPreview;
  const onLoadAttachmentPosterRef = useRef(onLoadAttachmentPoster);
  onLoadAttachmentPosterRef.current = onLoadAttachmentPoster;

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
    const ids = imageAttachmentIdsKey ? imageAttachmentIdsKey.split(",") : [];

    setPreviews(() => {
      const initial: Record<string, PreviewState> = {};
      for (const id of ids) {
        initial[id] = { status: "loading" };
      }
      return initial;
    });

    for (const id of ids) {
      void onLoadAttachmentPreviewRef
        .current(id)
        .then((result) => {
          if (cancelled) return;
          setPreviews((prev) => ({
            ...prev,
            [id]:
              result && result.dataUrl
                ? { status: "ready", dataUrl: result.dataUrl }
                : { status: "unavailable" },
          }));
        })
        .catch(() => {
          if (cancelled) return;
          setPreviews((prev) => ({
            ...prev,
            [id]: { status: "unavailable" },
          }));
        });
    }

    return () => {
      cancelled = true;
    };
  }, [report.id, imageAttachmentIdsKey]);

  useEffect(() => {
    setLightboxIndex(null);
    setPlayingClipId(null);
    setEditing(false);
    setEditError(null);
    setWithdrawOpen(false);
    setWithdrawError(null);
  }, [report.id]);

  // Load ONLY lightweight WebP poster thumbnails for sanitized clips that have one.
  // Never auto-fetch or auto-play clip video bytes until the user clicks Play.
  useEffect(() => {
    let cancelled = false;
    const ids = posterClipIdsKey ? posterClipIdsKey.split(",") : [];

    setPosters(() => {
      const initial: Record<string, PreviewState> = {};
      for (const id of ids) {
        initial[id] = { status: "loading" };
      }
      return initial;
    });

    for (const id of ids) {
      void onLoadAttachmentPosterRef
        .current(id)
        .then((result) => {
          if (cancelled) return;
          setPosters((prev) => ({
            ...prev,
            [id]:
              result && result.dataUrl
                ? { status: "ready", dataUrl: result.dataUrl }
                : { status: "unavailable" },
          }));
        })
        .catch(() => {
          if (cancelled) return;
          setPosters((prev) => ({
            ...prev,
            [id]: { status: "unavailable" },
          }));
        });
    }

    return () => {
      cancelled = true;
    };
  }, [report.id, posterClipIdsKey]);

  async function handleMeToo() {
    if (meTooBusy || alreadyMeToo) return;
    setMeTooBusy(true);
    setActionNotice(null);
    try {
      await onMeToo(report.id);
    } catch {
      setActionNotice("Could not update count right now.");
    } finally {
      setMeTooBusy(false);
    }
  }

  function handleOpenFlagDialog() {
    if (alreadyFlagged) return;
    setFlagReason("");
    setFlagError(null);
    setFlagDialogOpen(true);
  }

  async function handleConfirmFlag() {
    const validation = validateFlagReason(flagReason);
    if (validation) {
      setFlagError(validation);
      return;
    }

    setFlagSubmitting(true);
    setFlagError(null);
    try {
      const result = await onFlag(report.id, flagReason.trim());
      if (result.outcome === "flagged") {
        setFlagDialogOpen(false);
        setFlagReason("");
        setActionNotice("Post reported for review.");
      } else if (result.outcome === "rateLimited") {
        setFlagError(
          `${result.message} ${formatRetryAfter(result.retryAfterSecs)}`,
        );
      } else {
        setFlagError(result.message || "Could not report this post.");
      }
    } catch {
      setFlagError("Could not report this post.");
    } finally {
      setFlagSubmitting(false);
    }
  }

  async function handleSaveAttachment(att: PublicReportAttachment) {
    setSavingId(att.id);
    setSaveFeedback((prev) => {
      const next = { ...prev };
      delete next[att.id];
      return next;
    });

    try {
      const result = await onSaveAttachment(att.id);
      if (result.outcome === "saved") {
        setSaveFeedback((prev) => ({
          ...prev,
          [att.id]: { text: `Saved as ${result.fileName}`, isError: false },
        }));
      } else if (result.outcome === "failed") {
        setSaveFeedback((prev) => ({
          ...prev,
          [att.id]: {
            text: result.message || "Could not save file.",
            isError: true,
          },
        }));
      }
    } catch {
      setSaveFeedback((prev) => ({
        ...prev,
        [att.id]: { text: "Could not save file.", isError: true },
      }));
    } finally {
      setSavingId(null);
    }
  }

  const statusLabel = formatReportStatusLabel(report);
  const versionLabel = resolveReportVersionLabel(report);
  const canEditMine = Boolean(
    report.isMine &&
      (report.status === "open" ||
        (report.status === "known" && report.knownKind !== "wont_fix")),
  );
  const authorDisplayName =
    report.authorDisplayName && report.authorDisplayName.trim().length > 0
      ? report.authorDisplayName.trim()
      : null;

  const editHasSteps = report.subject !== "suggestion" && !editIsSuggestion;

  function handleStartEdit() {
    setEditTitle(report.title);
    setEditDescription(report.description);
    setEditSteps(report.steps);
    setEditShowAuthorName(Boolean(authorDisplayName));
    setEditIsSuggestion(Boolean(report.isSuggestion));
    setEditError(null);
    setActionNotice(null);
    setEditing(true);
  }

  async function handleSaveEdit() {
    if (!onEditReport || editSaving) return;
    const trimmedTitle = editTitle.trim();
    const trimmedDesc = editDescription.trim();
    const trimmedSteps = editSteps.trim();
    if (trimmedTitle.length < REPORT_TITLE_MIN || trimmedTitle.length > REPORT_TITLE_MAX) {
      setEditError(`Title must be ${REPORT_TITLE_MIN} to ${REPORT_TITLE_MAX} characters.`);
      return;
    }
    if (trimmedDesc.length < REPORT_DESCRIPTION_MIN || trimmedDesc.length > REPORT_DESCRIPTION_MAX) {
      setEditError(
        `Description must be ${REPORT_DESCRIPTION_MIN} to ${REPORT_DESCRIPTION_MAX} characters.`,
      );
      return;
    }
    if (editHasSteps && trimmedSteps.length > REPORT_STEPS_MAX) {
      setEditError(`Steps must be ${REPORT_STEPS_MAX} characters or fewer.`);
      return;
    }
    setEditSaving(true);
    setEditError(null);
    try {
      await onEditReport(report.id, {
        title: trimmedTitle,
        description: trimmedDesc,
        ...(editHasSteps ? { steps: trimmedSteps } : {}),
        ...(report.subject === "mod" ? { isSuggestion: editIsSuggestion } : {}),
        showAuthorName: editShowAuthorName,
      });
      setEditing(false);
      setActionNotice("Report updated.");
    } catch (err) {
      setEditError(
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "Could not save your changes.",
      );
    } finally {
      setEditSaving(false);
    }
  }

  async function handleConfirmWithdraw() {
    if (!onDeleteReport || withdrawBusy) return;
    setWithdrawBusy(true);
    setWithdrawError(null);
    try {
      await onDeleteReport(report.id);
      setWithdrawOpen(false);
    } catch (err) {
      setWithdrawError(
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : "Could not withdraw this report.",
      );
    } finally {
      setWithdrawBusy(false);
    }
  }
  const lightboxImages: ReportLightboxImage[] = useMemo(
    () =>
      imageAttachments.map((att) => {
        const preview = previews[att.id];
        return {
          id: att.id,
          fileName: att.fileName,
          sizeLabel: formatBytes(att.sizeBytes),
          dataUrl: preview?.status === "ready" ? preview.dataUrl : null,
        };
      }),
    [imageAttachments, previews],
  );
  const activeClipTarget: ReportClipModalTarget | null = useMemo(() => {
    if (!playingClipId) return null;
    const clip = clipAttachments.find(
      (att) => att.id === playingClipId && isPlayableSanitizedClip(att),
    );
    if (!clip) return null;
    const poster = posters[clip.id];
    return {
      id: clip.id,
      fileName: clip.fileName,
      sizeLabel: formatBytes(clip.sizeBytes),
      posterDataUrl: poster?.status === "ready" ? poster.dataUrl : null,
    };
  }, [playingClipId, clipAttachments, posters]);
  const hasSteps = report.steps.trim().length > 0;
  const isAdminReport =
    report.subject === "launcher" || report.subject === "suggestion";
  const replyText = isAdminReport
    ? (report.adminReply ?? report.creatorReply)
    : report.creatorReply;
  const replyAt = isAdminReport
    ? (report.adminReplyAt ?? report.creatorReplyAt)
    : report.creatorReplyAt;
  const hasCreatorReply = replyText !== null && replyText.trim().length > 0;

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
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex flex-wrap items-center gap-2.5">
                <h1 className="text-name leading-snug font-semibold whitespace-pre-wrap break-words text-text">
                  {report.title}
                </h1>
                <span className="shrink-0 rounded-full border border-line bg-raised px-2.5 py-0.5 text-small text-text">
                  {statusLabel}
                </span>
                {report.isSuggestion && (
                  <span className="shrink-0 rounded-full border border-line bg-raised px-2.5 py-0.5 text-small text-text">
                    Suggestion
                  </span>
                )}
                {report.editedAt && (
                  <span className="shrink-0 rounded-full border border-line bg-raised/70 px-2.5 py-0.5 text-small text-second">
                    Edited
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-small text-second">
                <span>{modTitle}</span>
                {versionLabel && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="numeral">{versionLabel}</span>
                  </>
                )}
                {report.gameBuild !== null && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="numeral">Build {report.gameBuild}</span>
                  </>
                )}
                <span aria-hidden="true">·</span>
                <span className="numeral">
                  {formatShortDate(report.createdAt)}
                </span>
                {authorDisplayName && (
                  <>
                    <span aria-hidden="true">·</span>
                    <span className="whitespace-pre-wrap break-words text-text">
                      by {authorDisplayName}
                    </span>
                  </>
                )}
                {report.reporterDiscord &&
                  report.reporterDiscord.trim().length > 0 && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span className="whitespace-pre-wrap break-words">
                        Discord: {report.reporterDiscord}
                      </span>
                    </>
                  )}
              </div>

              {report.notWorkingOnBuild && !report.isSuggestion && (
                <div className="flex items-center gap-1.5 text-small text-second">
                  <TriangleAlert
                    className="size-3.5 shrink-0 text-amber"
                    aria-hidden="true"
                  />
                  <span>Reported not working on this game build</span>
                </div>
              )}
            </div>
          </div>

          <div className="flex shrink-0 flex-wrap items-center gap-2">
            {canEditMine && onEditReport && !editing && (
              <Button variant="plain" icon={Pencil} onClick={handleStartEdit}>
                Edit report
              </Button>
            )}
            {canEditMine && onDeleteReport && (
              <Button
                variant="plain"
                icon={Trash2}
                onClick={() => {
                  setWithdrawError(null);
                  setWithdrawOpen(true);
                }}
              >
                Withdraw
              </Button>
            )}
            <Button
              variant="plain"
              icon={alreadyMeToo ? Check : Users}
              onClick={handleMeToo}
              disabled={meTooBusy || alreadyMeToo}
            >
              {`Me too · ${formatCount(report.meTooCount)}`}
            </Button>
            <Button
              variant="plain"
              icon={Flag}
              onClick={handleOpenFlagDialog}
              disabled={alreadyFlagged}
            >
              {alreadyFlagged ? "Reported" : "Report this post"}
            </Button>
          </div>
        </div>

        {actionNotice && (
          <div
            role="status"
            className="mt-4 rounded-lg border border-line bg-raised px-3.5 py-2 text-small text-text"
          >
            {actionNotice}
          </div>
        )}
      </header>

      <section className="flex flex-col gap-6 rounded-2xl border border-line bg-card p-6">
        {editing ? (
          <div className="flex max-w-[720px] flex-col gap-4">
            <SectionTitle>Edit report</SectionTitle>
            <Field label="Title" required htmlFor="edit-report-title">
              <TextField
                id="edit-report-title"
                value={editTitle}
                onChange={(val) => {
                  setEditTitle(val);
                  if (editError) setEditError(null);
                }}
                maxLength={REPORT_TITLE_MAX}
                disabled={editSaving}
              />
            </Field>
            <Field label="Description" required htmlFor="edit-report-description">
              <TextArea
                id="edit-report-description"
                value={editDescription}
                onChange={(val) => {
                  setEditDescription(val);
                  if (editError) setEditError(null);
                }}
                rows={5}
                maxLength={REPORT_DESCRIPTION_MAX}
                disabled={editSaving}
              />
            </Field>
            {editHasSteps && (
              <Field label="Steps to reproduce" htmlFor="edit-report-steps">
                <TextArea
                  id="edit-report-steps"
                  value={editSteps}
                  onChange={(val) => {
                    setEditSteps(val);
                    if (editError) setEditError(null);
                  }}
                  rows={4}
                  maxLength={REPORT_STEPS_MAX}
                  disabled={editSaving}
                />
              </Field>
            )}
            {report.subject === "mod" && (
              <TickBox
                checked={editIsSuggestion}
                onChange={setEditIsSuggestion}
                label="This is a suggestion, not a bug"
                disabled={editSaving}
              />
            )}
            <TickBox
              checked={editShowAuthorName}
              onChange={setEditShowAuthorName}
              label="Show my Discord name on this report"
              disabled={editSaving}
            />
            {editError && (
              <p role="alert" className="text-small text-amber">
                {editError}
              </p>
            )}
            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
              <Button
                variant="plain"
                onClick={() => {
                  setEditing(false);
                  setEditError(null);
                }}
                disabled={editSaving}
              >
                Cancel
              </Button>
              <Button
                variant="primary"
                onClick={() => void handleSaveEdit()}
                disabled={editSaving}
              >
                {editSaving ? "Saving…" : "Save changes"}
              </Button>
            </div>
          </div>
        ) : (
          <>
            <div className="flex max-w-[720px] flex-col gap-2.5">
              <SectionTitle>Description</SectionTitle>
              <p className="text-body whitespace-pre-wrap break-words text-text">
                {report.description}
              </p>
            </div>

            {hasSteps && (
              <div className="flex max-w-[720px] flex-col gap-2.5 border-t border-line pt-6">
                <SectionTitle>Steps</SectionTitle>
                <p className="text-body whitespace-pre-wrap break-words text-text">
                  {report.steps}
                </p>
              </div>
            )}
          </>
        )}
      </section>

      {report.attachments.length > 0 && (
        <section className="flex flex-col gap-5 rounded-2xl border border-line bg-card p-6">
          <SectionTitle>Attachments</SectionTitle>

          {imageAttachments.length > 0 && (
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              {imageAttachments.map((att, index) => {
                const state = previews[att.id] ?? { status: "loading" };
                const feedback = saveFeedback[att.id];

                return (
                  <div
                    key={att.id}
                    className="flex flex-col gap-2.5 rounded-xl border border-line bg-raised p-3"
                  >
                    {state.status === "ready" ? (
                      <button
                        type="button"
                        onClick={() => setLightboxIndex(index)}
                        className="group relative aspect-video w-full cursor-pointer overflow-hidden rounded-lg border border-line bg-window focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
                        aria-label={`View ${att.fileName}`}
                      >
                        <img
                          src={state.dataUrl}
                          alt={att.fileName}
                          className="size-full object-contain transition-transform duration-(--time-state) group-hover:scale-[1.02]"
                        />
                      </button>
                    ) : state.status === "loading" ? (
                      <div
                        className="flex aspect-video w-full items-center justify-center rounded-lg border border-line bg-window text-small text-second"
                        aria-busy="true"
                      >
                        Loading preview
                      </div>
                    ) : (
                      <div className="flex aspect-video w-full flex-col items-center justify-center gap-2 rounded-lg border border-line bg-window text-small text-second">
                        <ImageOff className="size-5" aria-hidden="true" />
                        <span>Preview unavailable</span>
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-small text-text">
                          {att.fileName}
                        </p>
                        <p className="numeral text-small text-second">
                          {formatBytes(att.sizeBytes)}
                        </p>
                      </div>
                      <Button
                        variant="plain"
                        icon={Download}
                        onClick={() => handleSaveAttachment(att)}
                        disabled={savingId === att.id}
                      >
                        Save
                      </Button>
                    </div>

                    {feedback && (
                      <p className="text-small text-second">{feedback.text}</p>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {clipAttachments.length > 0 && (
            <div className="flex flex-col gap-3">
              {clipAttachments.map((att) => {
                const feedback = saveFeedback[att.id];
                const posterState = posters[att.id];
                const playable = isPlayableSanitizedClip(att);

                return (
                  <ReportClipCard
                    key={att.id}
                    fileName={att.fileName}
                    sizeLabel={formatBytes(att.sizeBytes)}
                    sanitized={playable}
                    posterDataUrl={
                      posterState?.status === "ready"
                        ? posterState.dataUrl
                        : null
                    }
                    posterLoading={posterState?.status === "loading"}
                    saving={savingId === att.id}
                    feedbackText={feedback?.text ?? null}
                    onPlay={() => {
                      if (playable) setPlayingClipId(att.id);
                    }}
                    onSave={() => handleSaveAttachment(att)}
                  />
                );
              })}
            </div>
          )}
        </section>
      )}

      {hasCreatorReply && (
        <section className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6">
          <div className="flex flex-wrap items-baseline justify-between gap-2">
            <SectionTitle>
              {isAdminReport ? "Admin reply" : "Creator reply"}
            </SectionTitle>
            {replyAt && (
              <span className="numeral text-small text-second">
                {formatShortDate(replyAt)}
              </span>
            )}
          </div>
          <p className="max-w-[720px] text-body whitespace-pre-wrap break-words text-text">
            {replyText}
          </p>
        </section>
      )}

      {creatorTools}

      <Confirm
        title="Withdraw this report?"
        open={withdrawOpen}
        confirmLabel={withdrawBusy ? "Withdrawing…" : "Withdraw report"}
        cancelLabel="Cancel"
        confirmDisabled={withdrawBusy}
        onConfirm={() => void handleConfirmWithdraw()}
        onCancel={() => {
          if (!withdrawBusy) setWithdrawOpen(false);
        }}
        extra={
          withdrawError ? (
            <p role="alert" className="text-small text-amber">
              {withdrawError}
            </p>
          ) : undefined
        }
      >
        This permanently removes your report and its attachments from the public board.
      </Confirm>

      <Confirm
        title="Report this post"
        open={flagDialogOpen}
        confirmLabel={flagSubmitting ? "Sending" : "Send report"}
        cancelLabel="Cancel"
        confirmDisabled={flagSubmitting}
        onConfirm={handleConfirmFlag}
        onCancel={() => {
          if (!flagSubmitting) {
            setFlagDialogOpen(false);
          }
        }}
        extra={
          <Field
            label="Reason"
            required
            htmlFor="flag-report-reason"
            error={flagError}
          >
            <TextArea
              id="flag-report-reason"
              value={flagReason}
              onChange={(next) => {
                setFlagReason(next);
                if (flagError) setFlagError(null);
              }}
              placeholder="Explain why this post should be reviewed"
              rows={3}
              maxLength={FLAG_REASON_MAX}
              disabled={flagSubmitting}
            />
          </Field>
        }
      >
        This sends the report to moderation for review.
      </Confirm>

      <ReportImageLightbox
        images={lightboxImages}
        activeIndex={lightboxIndex}
        onIndexChange={setLightboxIndex}
        savingId={savingId}
        onSave={(attachmentId) => {
          const target = imageAttachments.find((att) => att.id === attachmentId);
          if (target) void handleSaveAttachment(target);
        }}
      />

      <ReportClipPlayerModal
        clip={activeClipTarget}
        onClose={() => setPlayingClipId(null)}
        onLoadClip={onLoadClip}
        saving={savingId !== null && savingId === activeClipTarget?.id}
        onSave={(attachmentId) => {
          const target = clipAttachments.find((att) => att.id === attachmentId);
          if (target) void handleSaveAttachment(target);
        }}
      />
    </div>
  );
}
