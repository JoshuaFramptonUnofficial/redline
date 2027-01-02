import { useCallback, useEffect, useState } from "react";
import { Send } from "lucide-react";
import { bridge } from "@/bridge";
import { type CreatorReport, type ReportDesk, toCreatorError } from "@/bridge/creator";
import { NoticeBar } from "@/parts/blocks";
import { Button, Field, Select, Switch, TextArea } from "@/parts/controls";
import { closedText } from "./closed-dialog";
import {
  type ReportChoice,
  type ReportStep,
  MAX_REASON,
  MAX_REPLY,
  MIN_REPLY,
  NO_VERSION,
  REPORT_CHOICES,
  currentChoice,
  isClosing,
  isReportChoice,
  reportSteps,
} from "./report-tools-logic";
import type { CreatorAccess } from "./use-creator";

export interface ReportToolsProps {
  reportId: string;
  /** The mod's versions, newest first, for "Fixed in". */
  versions: readonly string[];
  access: CreatorAccess;
  onChanged: (report: CreatorReport) => void;
}

/** On a report about the creator's own mod: its state, whose bug it is, and one public reply. */
export function ReportTools({ access, ...props }: ReportToolsProps) {
  return <ReportPanel {...props} access={access} desk={bridge.creator} />;
}

/** An admin needs no creator session: the sign-in is enough, and the server checks the role. */
const ADMIN_ACCESS: PanelAccess = {
  unlocked: true,
  problem: null,
  open: () => Promise.resolve(true),
  run: (task) => task(),
};

export interface AdminReportToolsProps extends Omit<ReportToolsProps, "access"> {
  /** A mod's report answers through its creator; one about Redline answers here. */
  aboutMod: boolean;
}

/** On any report, for an admin: its state and labels, and the reply on Redline's own reports. */
export function AdminReportTools({ aboutMod, ...props }: AdminReportToolsProps) {
  return (
    <ReportPanel
      {...props}
      access={ADMIN_ACCESS}
      desk={bridge.creator.admin}
      admin={{ aboutMod }}
    />
  );
}

type PanelAccess = Pick<CreatorAccess, "run" | "open" | "unlocked" | "problem">;

function ReportPanel({
  reportId,
  versions,
  access,
  onChanged,
  desk,
  admin = null,
}: Omit<ReportToolsProps, "access"> & {
  access: PanelAccess;
  desk: ReportDesk;
  admin?: { aboutMod: boolean } | null;
}) {
  const { run, open, unlocked, problem } = access;
  const [report, setReport] = useState<CreatorReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      setReport(await desk.openReport(reportId));
    } catch (cause) {
      const failed = toCreatorError(cause);
      if (failed.code !== "CREATOR_LOCKED") setError(failed.message);
    }
  }, [desk, reportId]);

  useEffect(() => {
    if (unlocked) void load();
  }, [unlocked, load]);

  /** Answers whether it worked, so a typed reply stays when it did not. */
  const act = async (task: () => Promise<CreatorReport>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    try {
      const next = await run(task);
      setReport(next);
      onChanged(next);
      return true;
    } catch (cause) {
      const failed = toCreatorError(cause);
      if (failed.code !== "CREATOR_LOCKED") setError(failed.message);
      return false;
    } finally {
      setBusy(false);
    }
  };

  const send = (step: ReportStep) =>
    step.kind === "status"
      ? desk.setReportStatus(reportId, step.change)
      : desk.setReportResolution(reportId, step.resolution, step.reason);

  return (
    <section
      aria-label={admin ? "Admin" : "Your mod"}
      className="flex flex-col gap-4 rounded-2xl border border-line bg-card p-6"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-col gap-1">
          <h2 className="headline text-name text-text">
            {admin ? "Admin" : "This is about your mod"}
          </h2>
          {report ? null : (
            <p className="text-small text-second">
              {!unlocked && problem ? closedText(problem) : error ? "" : "Loading…"}
            </p>
          )}
        </div>
        {!unlocked && problem ? (
          <Button variant="plain" onClick={() => void open()}>
            Try again
          </Button>
        ) : !report && error ? (
          <Button variant="plain" onClick={() => void load()}>
            Try again
          </Button>
        ) : null}
      </div>
      {error ? <NoticeBar>{error}</NoticeBar> : null}
      {report ? (
        <ReportControls
          // A saved change starts the fields again from the report as it is now.
          key={`${report.status}-${report.knownKind}-${report.resolution}-${report.fixedInVersion}`}
          report={report}
          versions={versions}
          busy={busy}
          audience={admin ? (admin.aboutMod ? "admin" : "redline") : "creator"}
          onSteps={(steps) =>
            void act(async () => {
              let latest = report;
              for (const step of steps) latest = await send(step);
              return latest;
            })
          }
          onGameBug={(next) => void act(() => desk.setReportGameBug(reportId, next))}
          onSuggestion={(next) =>
            void act(() => desk.setReportSuggestion(reportId, next))
          }
        />
      ) : null}
      {report && !admin ? (
        <ReportReply
          replied={report.hasCreatorReply}
          busy={busy}
          onReply={(text) => act(() => desk.replyReport(reportId, text))}
        />
      ) : null}
      {report && admin && !admin.aboutMod ? (
        <ReportReply
          key={report.adminReply ?? ""}
          replied={false}
          sent={report.adminReply ?? ""}
          busy={busy}
          onReply={(text) => act(() => desk.replyReport(reportId, text))}
        />
      ) : null}
      {admin ? (
        <p className="text-small text-second">
          {admin.aboutMod ? "Only the mod's creator can reply here. " : ""}
          Hide or delete a report in the admin portal.
        </p>
      ) : null}
    </section>
  );
}

export function ReportControls({
  report,
  versions,
  busy,
  audience = "creator",
  onSteps,
  onGameBug,
  onSuggestion,
}: {
  report: CreatorReport;
  versions: readonly string[];
  busy: boolean;
  /** Who reads this; a report about Redline itself ("redline") has no labels of a mod. */
  audience?: "creator" | "admin" | "redline";
  onSteps: (steps: ReportStep[]) => void;
  onGameBug: (isGameBug: boolean) => void;
  onSuggestion: (isSuggestion: boolean) => void;
}) {
  const [choice, setChoice] = useState<ReportChoice>(() => currentChoice(report));
  const [fixedIn, setFixedIn] = useState(report.fixedInVersion ?? versions[0] ?? NO_VERSION);
  const [reason, setReason] = useState(report.resolutionReason ?? "");
  const steps = reportSteps(report, choice, { fixedIn, reason });
  const named = report.fixedInVersion;
  const versionOptions = [
    ...(named && !versions.includes(named) ? [named, ...versions] : versions).map((version) => ({
      id: version,
      label: version,
    })),
    { id: NO_VERSION, label: "Not said" },
  ];
  const reasonLeft = MAX_REASON - reason.trim().length;
  const mod = audience === "creator" ? "your mod" : "the mod";
  return (
    <div className="flex flex-col gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        <Field label="State">
          <Select
            label="State"
            options={REPORT_CHOICES}
            value={choice}
            onChange={(id) => {
              if (isReportChoice(id)) setChoice(id);
            }}
          />
        </Field>
        {choice === "fixed" ? (
          <Field label="Fixed in version">
            <Select
              label="Fixed in version"
              options={versionOptions}
              value={fixedIn}
              onChange={setFixedIn}
            />
          </Field>
        ) : null}
      </div>
      {isClosing(choice) ? (
        <Field
          label="Why, for the player"
          htmlFor="report-reason"
          error={reasonLeft < 0 ? `Up to ${MAX_REASON} characters.` : null}
        >
          <TextArea id="report-reason" value={reason} onChange={setReason} rows={2} />
        </Field>
      ) : null}
      {steps.length > 0 ? (
        <div className="flex justify-end">
          <Button
            variant="primary"
            disabled={busy || (isClosing(choice) && reasonLeft < 0)}
            onClick={() => onSteps(steps)}
          >
            {busy ? "Saving…" : "Save state"}
          </Button>
        </div>
      ) : null}
      {audience === "redline" ? null : (
        <>
          <div className="flex items-center justify-between gap-4 border-t border-line pt-4">
            <div className="flex flex-col gap-0.5">
              <span className="text-body text-text">Suggestion</span>
              <span className="text-small text-second">An idea for {mod}, not a bug.</span>
            </div>
            <Switch
              checked={report.isSuggestion}
              onChange={onSuggestion}
              label="Suggestion"
              disabled={busy}
            />
          </div>
          <div className="flex items-center justify-between gap-4 border-t border-line pt-4">
            <div className="flex flex-col gap-0.5">
              <span className="text-body text-text">Bug in the game</span>
              <span className="text-small text-second">It happens without {mod} too.</span>
            </div>
            <Switch
              checked={report.isGameBug}
              onChange={onGameBug}
              label="Bug in the game"
              disabled={busy}
            />
          </div>
        </>
      )}
    </div>
  );
}

export function ReportReply({
  replied,
  sent = "",
  busy,
  onReply,
}: {
  replied: boolean;
  /** The reply that is there already, where it can be changed here. */
  sent?: string;
  busy: boolean;
  onReply: (text: string) => Promise<boolean>;
}) {
  const [text, setText] = useState(sent);
  if (replied) {
    return (
      <div className="flex flex-col gap-1.5 border-t border-line pt-4">
        <span className="text-small text-second">
          Your reply is on this page. You can change it in the Creator Portal.
        </span>
      </div>
    );
  }
  const length = text.trim().length;
  return (
    <div className="flex flex-col gap-3 border-t border-line pt-4">
      <Field
        label="Reply, everybody can read it"
        htmlFor="report-reply"
        error={length > MAX_REPLY ? `Up to ${MAX_REPLY.toLocaleString("en")} characters.` : null}
      >
        <TextArea id="report-reply" value={text} onChange={setText} rows={3} disabled={busy} />
      </Field>
      <div className="flex justify-end">
        <Button
          variant="plain"
          icon={Send}
          disabled={
            busy || length < MIN_REPLY || length > MAX_REPLY || text.trim() === sent.trim()
          }
          onClick={() => void onReply(text)}
        >
          {sent ? "Save reply" : "Send reply"}
        </Button>
      </div>
    </div>
  );
}
