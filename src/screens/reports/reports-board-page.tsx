import { useEffect, useMemo, useState, type ReactNode } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  CloudOff,
  Copy,
  LifeBuoy,
  MessageSquare,
  Plus,
  RefreshCw,
  Send,
  ShieldCheck,
  TriangleAlert,
  Users,
  X,
} from "lucide-react";
import type {
  BugReport,
  QueuedBugReport,
  ReportSubject,
  SendQueuedResult,
} from "@/bridge/types";
import type { CatalogueListing } from "@/catalogue/types";
import { EmptyState, SectionTitle, VerifyAndSend } from "@/parts/blocks";
import {
  Button,
  HoverText,
  IconButton,
  RadioGroup,
  Select,
  TickBox,
  type RadioOption,
  type SelectOption,
} from "@/parts/controls";
import {
  DISCORD_BUG_REPORTS_URL,
  GAME_BUG_REDIRECT_TEXT,
  copyTextToClipboard,
  filterReportsForBoard,
  formatCount,
  formatReportCardSubLabel,
  formatShortDate,
  groupColumnReportsBySubject,
  groupReportsByStatus,
  isReportScope,
  readPersistedExpandedStacks,
  resolveModTitle,
  resolveReportSubjectTitle,
  resolveReportVersionLabel,
  toggleExpandedStackKey,
  writePersistedExpandedStacks,
  type ReportBoardColumnStatus,
  type ReportScope,
  type ReportStackGroup,
} from "./reports-logic";

const SCOPE_OPTIONS: RadioOption[] = [
  { id: "all", label: "All" },
  { id: "installed", label: "Installed" },
  { id: "mod", label: "One mod" },
  { id: "launcher", label: "Redline" },
  { id: "suggestion", label: "Suggestions" },
];

export interface ReportsBoardPageProps {
  listings: CatalogueListing[];
  installedModIds: string[];
  reports: BugReport[];
  queuedReports: QueuedBugReport[];
  loading: boolean;
  offline: boolean;
  scope: ReportScope;
  selectedModId: string | null;
  myReportsOnly: boolean;
  showGameBugs: boolean;
  onScopeChange: (scope: ReportScope) => void;
  onSelectedModIdChange: (modId: string | null) => void;
  onMyReportsOnlyChange: (myReportsOnly: boolean) => void;
  onShowGameBugsChange: (showGameBugs: boolean) => void;
  onRefresh: () => void;
  onNewReport: (modId?: string, subject?: ReportSubject) => void;
  onOpenReport: (report: BugReport) => void;
  onOpenSupport: () => void;
  onFlushOutbox: () => void;
  onCancelQueued: (queueId: string) => void;
  /** Sends one queued report with a fresh quick-check token ("Verify and send"); without it the button is not shown. */
  onSendQueued?: (queueId: string, turnstileToken: string) => Promise<SendQueuedResult>;
  /** True where there is no real window (a plain browser): the quick check passes without a frame. */
  humanCheckStandIn?: boolean;
  flushingOutbox: boolean;
  flashNotice?: { text: string; queued?: boolean } | null;
  onDismissFlashNotice?: () => void;
  /** Controlled set of expanded stack keys (`${status}:${subjectKey}`); falls back to localStorage when omitted. */
  expandedStacks?: ReadonlySet<string>;
  /** Called when the player expands or collapses a stacked subject group. */
  onToggleStack?: (stackKey: string) => void;
}

export function ReportsBoardPage({
  listings,
  installedModIds,
  reports,
  queuedReports,
  loading,
  offline,
  scope,
  selectedModId,
  myReportsOnly,
  showGameBugs,
  onScopeChange,
  onSelectedModIdChange,
  onMyReportsOnlyChange,
  onShowGameBugsChange,
  onRefresh,
  onNewReport,
  onOpenReport,
  onOpenSupport,
  onFlushOutbox,
  onCancelQueued,
  onSendQueued,
  humanCheckStandIn = false,
  flushingOutbox,
  flashNotice = null,
  onDismissFlashNotice,
  expandedStacks,
  onToggleStack,
}: ReportsBoardPageProps) {
  const [copiedDiscord, setCopiedDiscord] = useState(false);
  const [verifyingId, setVerifyingId] = useState<string | null>(null);
  const [uncontrolledExpandedStacks, setUncontrolledExpandedStacks] = useState<
    Set<string>
  >(() => readPersistedExpandedStacks());

  const activeExpandedStacks = expandedStacks ?? uncontrolledExpandedStacks;

  function handleToggleStack(stackKey: string) {
    if (onToggleStack) {
      onToggleStack(stackKey);
    }
    if (expandedStacks === undefined) {
      setUncontrolledExpandedStacks((prev) => {
        const next = toggleExpandedStackKey(prev, stackKey);
        writePersistedExpandedStacks(next);
        return next;
      });
    }
  }

  useEffect(() => {
    if (!copiedDiscord) return;
    const timer = window.setTimeout(() => setCopiedDiscord(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copiedDiscord]);

  const modOptions = useMemo<SelectOption[]>(
    () =>
      [...listings]
        .sort((a, b) => a.title.localeCompare(b.title))
        .map((listing) => ({
          id: listing.id,
          label: listing.title,
        })),
    [listings],
  );

  const visibleReports = useMemo(
    () =>
      filterReportsForBoard(reports, {
        scope: myReportsOnly ? "all" : scope,
        selectedModId: myReportsOnly ? null : selectedModId,
        installedModIds,
        showGameBugs: myReportsOnly ? true : showGameBugs,
      }),
    [reports, myReportsOnly, scope, selectedModId, installedModIds, showGameBugs],
  );

  const grouped = useMemo(
    () => groupReportsByStatus(visibleReports),
    [visibleReports],
  );

  const myReportsBadgeCount = myReportsOnly
    ? visibleReports.length + queuedReports.length
    : queuedReports.length;

  const boardHeading = useMemo(() => {
    if (myReportsOnly) return "My reports";
    if (scope === "launcher") return "Redline";
    if (scope === "suggestion") return "Suggestions";
    if (scope === "installed") return "Installed mods";
    if (scope === "mod" && selectedModId) {
      return resolveModTitle(selectedModId, listings);
    }
    return "Reports";
  }, [myReportsOnly, scope, selectedModId, listings]);

  const newReportPreselectModId =
    scope === "mod" && selectedModId ? selectedModId : undefined;
  const newReportPreselectSubject: ReportSubject | undefined =
    scope === "launcher"
      ? "launcher"
      : scope === "suggestion"
        ? "suggestion"
        : undefined;

  async function handleCopyDiscordUrl() {
    const ok = await copyTextToClipboard(DISCORD_BUG_REPORTS_URL);
    if (ok) {
      setCopiedDiscord(true);
    }
  }

  function renderCard(report: BugReport) {
    const subjectTitle = resolveReportSubjectTitle(report, listings);
    const versionLabel = resolveReportVersionLabel(report);
    const subLabel = formatReportCardSubLabel(report);
    const isAdminReport =
      report.subject === "launcher" || report.subject === "suggestion";
    const replyText = isAdminReport
      ? (report.adminReply ?? report.creatorReply)
      : report.creatorReply;
    const hasCreatorReply = replyText !== null && replyText.trim().length > 0;
    const replyLabel = isAdminReport ? "Admin replied" : "Creator replied";

    return (
      <button
        key={report.id}
        type="button"
        onClick={() => onOpenReport(report)}
        className="flex w-full cursor-pointer flex-col gap-2.5 rounded-2xl border border-line bg-card p-4 text-left transition-colors duration-(--time-state) hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
      >
        <p className="line-clamp-3 text-body font-medium whitespace-pre-wrap break-words text-text">
          {report.title}
        </p>

        <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-small text-second">
          <span className="truncate">{subjectTitle}</span>
          {versionLabel && (
            <>
              <span aria-hidden="true">·</span>
              <span className="numeral shrink-0">{versionLabel}</span>
            </>
          )}
          {report.authorDisplayName && report.authorDisplayName.trim().length > 0 && (
            <>
              <span aria-hidden="true">·</span>
              <span className="truncate">by {report.authorDisplayName.trim()}</span>
            </>
          )}
          {report.isSuggestion && (
            <span className="shrink-0 rounded-full border border-line bg-raised px-1.5 py-0 text-small text-text">
              Suggestion
            </span>
          )}
          {report.editedAt && (
            <span className="shrink-0 rounded-full border border-line bg-raised px-1.5 py-0 text-small text-second">
              Edited
            </span>
          )}
        </div>

        <div className="flex items-center justify-between gap-2 pt-0.5">
          <div className="flex min-w-0 items-center gap-2 text-small text-second">
            {subLabel && <span className="truncate">{subLabel}</span>}
            {report.notWorkingOnBuild && !report.isSuggestion && (
              <HoverText text="Reported not working on this game build">
                <span
                  className="inline-flex shrink-0 items-center text-amber"
                  aria-label="Reported not working on this game build"
                >
                  <TriangleAlert className="size-3.5" aria-hidden="true" />
                </span>
              </HoverText>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-3 text-small text-second">
            {hasCreatorReply && (
              <HoverText text={replyLabel}>
                <span
                  className="inline-flex items-center text-second"
                  aria-label={replyLabel}
                >
                  <MessageSquare className="size-3.5" aria-hidden="true" />
                </span>
              </HoverText>
            )}

            <span
              className="inline-flex items-center gap-1 text-second"
              aria-label={`${report.meTooCount} me too`}
            >
              <Users className="size-3.5" aria-hidden="true" />
              <span className="numeral">{formatCount(report.meTooCount)}</span>
            </span>
          </div>
        </div>
      </button>
    );
  }

  const useSubjectStacks =
    myReportsOnly || scope === "all" || scope === "installed";

  function renderColumn(
    statusKey: ReportBoardColumnStatus,
    title: string,
    items: BugReport[],
  ) {
    const groups = useSubjectStacks
      ? groupColumnReportsBySubject(statusKey, items, listings)
      : null;

    return (
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-col items-start gap-2">
          <div className="flex items-baseline gap-2">
            <h2 className="headline text-section leading-none text-text">
              {title}
            </h2>
            <span className="numeral text-body text-second">
              {items.length}
            </span>
          </div>
          <span
            aria-hidden="true"
            className="block h-(--line-red) w-(--line-section) bg-red"
          />
        </div>

        {items.length === 0 ? (
          <p className="py-2 text-small text-second">None</p>
        ) : (
          <div className="flex flex-col gap-3">
            {groups
              ? groups.map((group) =>
                  group.reports.length <= 1 ? (
                    renderCard(group.reports[0])
                  ) : (
                    <ReportStackGroupView
                      key={group.stackKey}
                      group={group}
                      expanded={activeExpandedStacks.has(group.stackKey)}
                      onToggle={handleToggleStack}
                      renderCard={renderCard}
                    />
                  ),
                )
              : items.map(renderCard)}
          </div>
        )}
      </div>
    );
  }

  const showEmptyBoard =
    !loading &&
    visibleReports.length === 0 &&
    !(myReportsOnly && queuedReports.length > 0);

  return (
    <div className="flex min-h-full gap-6">
      <aside
        aria-label="Show"
        className="flex w-(--filter-width) shrink-0 flex-col gap-5 border-r border-line pr-6"
      >
        <SectionTitle>Show</SectionTitle>

        <div className="flex flex-col gap-3">
          <RadioGroup
            name="reports-scope"
            label="Show reports for"
            options={SCOPE_OPTIONS}
            value={scope}
            onChange={(next) => {
              if (isReportScope(next)) {
                onScopeChange(next);
              }
            }}
          />

          {scope === "mod" && (
            <Select
              label="Mod"
              options={modOptions}
              value={selectedModId}
              onChange={(id) => onSelectedModIdChange(id)}
              placeholder="Choose a mod"
            />
          )}
        </div>

        <div className="flex flex-col gap-3 border-t border-line pt-4">
          <div className="flex items-center justify-between gap-2">
            <TickBox
              checked={myReportsOnly}
              onChange={onMyReportsOnlyChange}
              label="My reports"
            />
            {myReportsBadgeCount > 0 && (
              <span className="numeral text-small text-second">
                {myReportsBadgeCount}
              </span>
            )}
          </div>

          <TickBox
            checked={showGameBugs}
            onChange={onShowGameBugsChange}
            label="Game bugs"
          />
        </div>

        {queuedReports.length > 0 && (
          <div
            role="status"
            className="flex flex-col gap-2.5 rounded-lg border border-line bg-raised p-3"
          >
            <div className="flex items-center gap-2 text-small text-text">
              <CloudOff
                className="size-4 shrink-0 text-second"
                aria-hidden="true"
              />
              <span className="numeral">
                {queuedReports.length}{" "}
                {queuedReports.length === 1
                  ? "report waiting to send"
                  : "reports waiting to send"}
              </span>
            </div>
            <Button
              variant="plain"
              icon={Send}
              onClick={onFlushOutbox}
              disabled={flushingOutbox}
              className="w-full justify-center"
            >
              {flushingOutbox ? "Sending" : "Send now"}
            </Button>
          </div>
        )}

        <div className="mt-auto flex flex-col gap-2.5 border-t border-line pt-4 pb-2">
          <span className="headline text-label leading-none tracking-label text-second">
            Support
          </span>
          <Button
            variant="plain"
            icon={LifeBuoy}
            onClick={onOpenSupport}
            className="w-full justify-center"
          >
            Contact support
          </Button>
        </div>
      </aside>

      <section
        aria-label="Bug reports"
        className="flex min-w-0 flex-1 flex-col gap-5 pb-16"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex min-w-0 items-baseline gap-3">
            <h1 className="headline truncate text-section leading-none text-text">
              {boardHeading}
            </h1>
            {loading && (
              <span className="text-small text-second" aria-live="polite">
                Updating
              </span>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <IconButton
              icon={RefreshCw}
              label="Refresh reports"
              onClick={onRefresh}
              disabled={loading}
            />
            <Button
              variant="primary"
              icon={Plus}
              onClick={() =>
                onNewReport(newReportPreselectModId, newReportPreselectSubject)
              }
            >
              Report
            </Button>
          </div>
        </div>

        {flashNotice && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised px-4 py-2.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5 text-body text-text">
              {flashNotice.queued ? (
                <CloudOff
                  className="size-4 shrink-0 text-second"
                  aria-hidden="true"
                />
              ) : (
                <Check
                  className="size-4 shrink-0 text-green"
                  aria-hidden="true"
                />
              )}
              <span>{flashNotice.text}</span>
            </div>
            {onDismissFlashNotice && (
              <IconButton
                icon={X}
                label="Dismiss notice"
                onClick={onDismissFlashNotice}
              />
            )}
          </div>
        )}

        {offline && (
          <div
            role="status"
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised px-4 py-2.5"
          >
            <div className="flex min-w-0 flex-1 items-center gap-2.5 text-body text-text">
              <CloudOff
                className="size-4 shrink-0 text-second"
                aria-hidden="true"
              />
              <span>Offline. Showing saved reports.</span>
            </div>
            <Button
              variant="plain"
              icon={RefreshCw}
              onClick={onRefresh}
              disabled={loading}
            >
              Refresh
            </Button>
          </div>
        )}

        {showGameBugs && (
          <div className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-4">
            <p className="text-body text-text">{GAME_BUG_REDIRECT_TEXT}</p>
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised px-3 py-2">
              <code className="min-w-0 flex-1 text-small break-all text-second select-all">
                {DISCORD_BUG_REPORTS_URL}
              </code>
              <Button
                variant="plain"
                icon={copiedDiscord ? Check : Copy}
                onClick={handleCopyDiscordUrl}
              >
                {copiedDiscord ? "Copied" : "Copy link"}
              </Button>
            </div>
          </div>
        )}

        {myReportsOnly && queuedReports.length > 0 && (
          <div className="flex flex-col gap-3">
            <div className="flex flex-col items-start gap-2">
              <div className="flex items-baseline gap-2">
                <h2 className="headline text-section leading-none text-text">
                  Waiting to send
                </h2>
                <span className="numeral text-body text-second">
                  {queuedReports.length}
                </span>
              </div>
              <span
                aria-hidden="true"
                className="block h-(--line-red) w-(--line-section) bg-red"
              />
            </div>

            <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
              {queuedReports.map((item) => {
                const subjectTitle = resolveReportSubjectTitle(item, listings);
                const versionLabel = resolveReportVersionLabel(item);
                return (
                  <div
                    key={item.queueId}
                    className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-4"
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0 flex-1">
                        <p className="text-body font-medium whitespace-pre-wrap break-words text-text">
                          {item.title}
                        </p>
                        <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-small text-second">
                          <span>{subjectTitle}</span>
                          {versionLabel && (
                            <>
                              <span aria-hidden="true">·</span>
                              <span className="numeral">{versionLabel}</span>
                            </>
                          )}
                          <span aria-hidden="true">·</span>
                          <span className="numeral">
                            {formatShortDate(item.createdAt)}
                          </span>
                        </div>
                      </div>
                      <span className="shrink-0 rounded-full border border-line bg-raised px-2.5 py-0.5 text-small text-second">
                        {item.needsVerification ? "Needs verification" : "Queued"}
                      </span>
                    </div>

                    {(item.lastError || item.needsVerification) && (
                      <div className="flex items-start gap-2 rounded-lg border border-line bg-raised px-3 py-2 text-small text-text">
                        <TriangleAlert
                          className="mt-0.5 size-4 shrink-0 text-amber"
                          aria-hidden="true"
                        />
                        <span className="whitespace-pre-wrap break-words">
                          {item.lastError ||
                            "Verification is required before this report can send."}
                        </span>
                      </div>
                    )}

                    {onSendQueued && verifyingId === item.queueId && (
                      <VerifyAndSend
                        standIn={humanCheckStandIn}
                        noun="report"
                        onSend={(token) => onSendQueued(item.queueId, token)}
                        onClose={() => setVerifyingId(null)}
                      />
                    )}

                    <div className="flex flex-wrap items-center justify-end gap-2">
                      <Button
                        variant="plain"
                        icon={X}
                        onClick={() => onCancelQueued(item.queueId)}
                      >
                        Cancel
                      </Button>
                      {onSendQueued &&
                        item.needsVerification &&
                        verifyingId !== item.queueId && (
                          <Button
                            variant="plain"
                            icon={ShieldCheck}
                            onClick={() => setVerifyingId(item.queueId)}
                          >
                            Verify and send
                          </Button>
                        )}
                      <Button
                        variant="plain"
                        icon={Send}
                        onClick={onFlushOutbox}
                        disabled={flushingOutbox}
                      >
                        {flushingOutbox ? "Sending" : "Send now"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {showEmptyBoard ? (
          <EmptyState
            title={
              myReportsOnly
                ? "No reports from this PC yet"
                : scope === "mod" && !selectedModId
                  ? "Choose a mod"
                  : "No reports yet"
            }
            action={{
              label: "Report",
              onClick: () =>
                onNewReport(newReportPreselectModId, newReportPreselectSubject),
            }}
          />
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-3">
            {renderColumn("open", "Open", grouped.open)}
            {renderColumn("known", "Known", grouped.known)}
            {renderColumn("fixed", "Fixed", grouped.fixed)}
          </div>
        )}
      </section>
    </div>
  );
}

export interface ReportStackGroupViewProps {
  group: ReportStackGroup;
  expanded: boolean;
  onToggle: (stackKey: string) => void;
  renderCard: (report: BugReport) => ReactNode;
}

export function ReportStackGroupView({
  group,
  expanded,
  onToggle,
  renderCard,
}: ReportStackGroupViewProps) {
  const isAdminSubject =
    group.subjectKey === "launcher" || group.subjectKey === "suggestion";
  const replyLabel = isAdminSubject ? "Admin replied" : "Creator replied";

  if (expanded) {
    return (
      <div
        data-report-stack-expanded={group.stackKey}
        className="flex flex-col gap-3"
      >
        <button
          type="button"
          data-report-stack={group.stackKey}
          aria-expanded={true}
          onClick={() => onToggle(group.stackKey)}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-line bg-raised px-3.5 py-2.5 text-left transition-colors duration-(--time-state) hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
        >
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-body font-semibold text-text">
              {group.title}
            </span>
            <span className="numeral shrink-0 rounded-full border border-line bg-card px-2 py-0.5 text-small text-second">
              {group.reports.length} reports
            </span>
          </div>
          <ChevronDown
            className="size-4 shrink-0 text-second"
            aria-hidden="true"
          />
        </button>

        <div className="flex flex-col gap-3">
          {group.reports.map(renderCard)}
        </div>
      </div>
    );
  }

  const hasThreeOrMore = group.reports.length >= 3;

  return (
    <div className={hasThreeOrMore ? "relative pb-3" : "relative pb-2"}>
      {hasThreeOrMore && (
        <span
          aria-hidden="true"
          className="pointer-events-none absolute inset-x-3 top-2 bottom-0 rounded-2xl border border-line bg-raised/70"
        />
      )}
      <span
        aria-hidden="true"
        className={
          hasThreeOrMore
            ? "pointer-events-none absolute inset-x-1.5 top-1 bottom-1.5 rounded-2xl border border-line bg-raised"
            : "pointer-events-none absolute inset-x-1.5 top-1 bottom-0 rounded-2xl border border-line bg-raised"
        }
      />

      <button
        type="button"
        data-report-stack={group.stackKey}
        aria-expanded={false}
        onClick={() => onToggle(group.stackKey)}
        className="relative z-10 flex w-full cursor-pointer flex-col gap-2.5 rounded-2xl border border-line bg-card p-4 text-left transition-colors duration-(--time-state) hover:bg-raised focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
      >
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <span className="truncate text-body font-semibold text-text">
              {group.title}
            </span>
            <span className="numeral shrink-0 rounded-full border border-line bg-raised px-2 py-0.5 text-small text-second">
              {group.reports.length} reports
            </span>
          </div>
          <ChevronRight
            className="size-4 shrink-0 text-second"
            aria-hidden="true"
          />
        </div>

        <p className="line-clamp-2 text-body font-medium whitespace-pre-wrap break-words text-second">
          {group.reports[0].title}
        </p>

        <div className="flex items-center justify-between gap-2 pt-0.5 text-small text-second">
          <span className="truncate">Click to expand</span>

          <div className="flex shrink-0 items-center gap-3">
            {group.hasNotWorkingOnBuild && (
              <HoverText text="Includes report marked not working on this game build">
                <span
                  className="inline-flex shrink-0 items-center text-amber"
                  aria-label="Includes report marked not working on this game build"
                >
                  <TriangleAlert className="size-3.5" aria-hidden="true" />
                </span>
              </HoverText>
            )}

            {group.hasReply && (
              <HoverText text={replyLabel}>
                <span
                  className="inline-flex items-center text-second"
                  aria-label={replyLabel}
                >
                  <MessageSquare className="size-3.5" aria-hidden="true" />
                </span>
              </HoverText>
            )}

            <span
              className="inline-flex items-center gap-1 text-second"
              aria-label={`${group.totalMeToo} me too`}
            >
              <Users className="size-3.5" aria-hidden="true" />
              <span className="numeral">{formatCount(group.totalMeToo)}</span>
            </span>
          </div>
        </div>
      </button>
    </div>
  );
}
