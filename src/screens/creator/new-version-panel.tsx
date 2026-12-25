import { type FormEvent, useState } from "react";
import { ExternalLink, FileUp, Pause, Play, Plus, RefreshCw, X } from "lucide-react";
import type { CreatorBuild, CreatorSubmission, PickedModFile, UploadResult } from "@/bridge/creator";
import type { ListingKind } from "@/catalogue/types";
import { NoticeBar } from "@/parts/blocks";
import {
  Button,
  Dialog,
  Field,
  IconButton,
  ProgressRing,
  Select,
  TextArea,
  TextField,
  TickBox,
} from "@/parts/controls";
import { formatBytes } from "@/screens/mod-page/format";
import { buildOptions } from "./edit-fields";
import {
  type NewVersionDraft,
  canTakeBack,
  manifestHint,
  notesProblem,
  readyToSend,
  submissionWords,
  updatesHere,
  versionProblem,
} from "./new-version-logic";
import type { NewVersionState, UploadPhase } from "./use-new-version";
import { openPortal } from "./closed-dialog";

/** Above the version history, for the mod's creator only. */
export function NewVersion({
  modId,
  kind,
  versions,
  trusted,
  state,
}: {
  modId: string;
  kind: ListingKind;
  /** The versions there are already. */
  versions: readonly string[];
  trusted: boolean;
  state: NewVersionState;
}) {
  if (!updatesHere(kind)) {
    return (
      <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-small text-second">
          New versions of a pack are made in the Creator Portal.
        </p>
        <Button variant="plain" icon={ExternalLink} onClick={openPortal}>
          Open Creator Portal
        </Button>
      </div>
    );
  }
  if (state.panel?.modId !== modId) {
    return (
      <div className="mb-4 flex flex-col gap-3">
        <div className="flex justify-end">
          <Button
            variant="plain"
            icon={Plus}
            disabled={state.busy}
            onClick={() => void state.start(modId, kind)}
          >
            New version
          </Button>
        </div>
        {state.error ? <NoticeBar>{state.error}</NoticeBar> : null}
      </div>
    );
  }
  if (state.submission) {
    return (
      <SentVersionCard
        submission={state.submission}
        busy={state.busy}
        error={state.error}
        onTakeBack={() => void state.takeBack()}
        onClose={state.close}
      />
    );
  }
  return (
    <>
      <NewVersionForm
        modId={modId}
        versions={versions}
        trusted={trusted}
        draft={state.draft}
        builds={state.panel.builds}
        file={state.file}
        phase={state.phase}
        sentBytes={state.sentBytes}
        manifest={state.manifest}
        busy={state.busy}
        error={state.error}
        onChange={state.change}
        onPick={() => void state.pick()}
        onPause={state.pause}
        onResume={() => void state.resume()}
        onCancelUpload={state.cancelUpload}
        onSend={() => void state.send()}
        onClose={state.close}
      />
      <FreshCodeDialog
        open={state.askCode}
        busy={state.busy}
        error={state.codeError}
        onSend={(code) => void state.send(code)}
        onClose={state.closeCode}
      />
    </>
  );
}

export interface NewVersionFormProps {
  modId: string;
  versions: readonly string[];
  trusted: boolean;
  draft: NewVersionDraft;
  builds: readonly CreatorBuild[];
  file: PickedModFile | null;
  phase: UploadPhase | null;
  sentBytes: number;
  manifest: UploadResult | null;
  busy: boolean;
  error: string | null;
  onChange: (patch: Partial<NewVersionDraft>) => void;
  onPick: () => void;
  onPause: () => void;
  onResume: () => void;
  onCancelUpload: () => void;
  onSend: () => void;
  onClose: () => void;
}

export function NewVersionForm({
  modId,
  versions,
  trusted,
  draft,
  builds,
  file,
  phase,
  sentBytes,
  manifest,
  busy,
  error,
  onChange,
  onPick,
  onPause,
  onResume,
  onCancelUpload,
  onSend,
  onClose,
}: NewVersionFormProps) {
  const hint = manifestHint(modId, draft.version, manifest);
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSend();
  };
  return (
    <form
      onSubmit={submit}
      aria-label="New version"
      className="mb-4 flex flex-col gap-4 rounded-lg border border-line bg-raised/40 p-4"
    >
      <h2 className="headline text-name text-text">New version</h2>
      <Field label="File" required>
        {file && phase ? (
          <FileRow
            file={file}
            phase={phase}
            sentBytes={sentBytes}
            onPause={onPause}
            onResume={onResume}
            onCancel={onCancelUpload}
          />
        ) : (
          <div>
            <Button type="button" variant="plain" icon={FileUp} disabled={busy} onClick={onPick}>
              Choose file
            </Button>
          </div>
        )}
      </Field>
      <div className="grid gap-4 md:grid-cols-2">
        <Field
          label="Version"
          required
          htmlFor="new-version-name"
          error={versionProblem(draft.version, versions)}
        >
          <TextField
            id="new-version-name"
            value={draft.version}
            onChange={(version) => onChange({ version })}
            placeholder="1.2.0"
            maxLength={64}
            className="numeral"
          />
        </Field>
        <Field label="Made for game build" required>
          <Select
            label="Made for game build"
            required
            options={buildOptions(builds, draft.gameBuild ?? 0)}
            value={draft.gameBuild === null ? null : String(draft.gameBuild)}
            onChange={(id) => onChange({ gameBuild: Number(id) })}
            placeholder="Pick a build"
          />
        </Field>
      </div>
      {hint ? <p className="text-small text-second">{hint}</p> : null}
      <Field label="What is new" htmlFor="new-version-notes" error={notesProblem(draft.notes)}>
        <TextArea
          id="new-version-notes"
          value={draft.notes}
          onChange={(notes) => onChange({ notes })}
          rows={4}
        />
      </Field>
      <TickBox
        checked={draft.rightsConfirmed}
        onChange={(rightsConfirmed) => onChange({ rightsConfirmed })}
        label="I made this file or may share it *"
      />
      {error ? <NoticeBar>{error}</NoticeBar> : null}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="min-w-0 flex-1 basis-60 text-small text-second">
          {trusted
            ? "After the check it waits a short while, then goes live by itself."
            : "After the check somebody looks at it before it goes live."}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="button" variant="plain" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button
            type="submit"
            variant="primary"
            disabled={busy || !readyToSend(draft, phase === "done", versions)}
          >
            {busy ? "Sending…" : trusted ? "Send" : "Send for review"}
          </Button>
        </div>
      </div>
    </form>
  );
}

function FileRow({
  file,
  phase,
  sentBytes,
  onPause,
  onResume,
  onCancel,
}: {
  file: PickedModFile;
  phase: UploadPhase;
  sentBytes: number;
  onPause: () => void;
  onResume: () => void;
  onCancel: () => void;
}) {
  const percent =
    phase === "done" ? 100 : Math.min(99, Math.floor((sentBytes / file.sizeBytes) * 100));
  const words = {
    sending: `${percent}% of ${formatBytes(file.sizeBytes)}`,
    paused: `Paused at ${percent}%`,
    failed: `Stopped at ${percent}%`,
    done: `${formatBytes(file.sizeBytes)}, uploaded`,
  }[phase];
  return (
    <div className="flex flex-wrap items-center gap-3 rounded-lg border border-line bg-raised px-3 py-2">
      <ProgressRing value={percent} size={24} label={`Upload ${percent}%`} />
      <div className="flex min-w-0 flex-1 basis-40 flex-col">
        <span className="truncate text-body text-text">{file.name}</span>
        <span className="numeral text-small text-second">{words}</span>
      </div>
      <div className="flex items-center gap-1">
        {phase === "sending" ? (
          <IconButton icon={Pause} label="Pause upload" onClick={onPause} />
        ) : null}
        {phase === "paused" ? (
          <IconButton icon={Play} label="Go on" onClick={onResume} />
        ) : null}
        {phase === "failed" ? (
          <IconButton icon={RefreshCw} label="Try again" onClick={onResume} />
        ) : null}
        <IconButton icon={X} label="Remove file" onClick={onCancel} />
      </div>
    </div>
  );
}

export function SentVersionCard({
  submission,
  busy,
  error,
  onTakeBack,
  onClose,
}: {
  submission: CreatorSubmission;
  busy: boolean;
  error: string | null;
  onTakeBack: () => void;
  onClose: () => void;
}) {
  const words = submissionWords(submission);
  return (
    <div className="mb-4 flex flex-col gap-2">
      <NoticeBar
        tone={words.problem ? "warning" : "plain"}
        role={words.problem ? "alert" : "status"}
        detail={
          words.details.length > 0 ? (
            <span className="flex flex-col gap-1 break-words">
              {words.details.map((line) => (
                <span key={line}>{line}</span>
              ))}
            </span>
          ) : undefined
        }
        action={
          canTakeBack(submission) && !words.problem
            ? { label: "Take back", onClick: onTakeBack, disabled: busy }
            : undefined
        }
        trailing={<IconButton icon={X} label="Close" onClick={onClose} />}
      >
        {submission.version ? `Version ${submission.version}. ` : ""}
        {words.text}
      </NoticeBar>
      {error ? <NoticeBar>{error}</NoticeBar> : null}
    </div>
  );
}

/** Trusted creators skip the review, so a version of theirs needs a code of this very moment. */
function FreshCodeDialog({
  open,
  busy,
  error,
  onSend,
  onClose,
}: {
  open: boolean;
  busy: boolean;
  error: string | null;
  onSend: (code: string) => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      title="One fresh code"
      description="Your versions go live without a review, so each one needs a new code."
      open={open}
      onClose={onClose}
    >
      {open ? <FreshCodeForm busy={busy} error={error} onSend={onSend} /> : null}
    </Dialog>
  );
}

function FreshCodeForm({
  busy,
  error,
  onSend,
}: {
  busy: boolean;
  error: string | null;
  onSend: (code: string) => void;
}) {
  const [code, setCode] = useState("");
  const digits = code.replace(/\s/g, "");
  const submit = (event: FormEvent) => {
    event.preventDefault();
    onSend(digits);
  };
  return (
    <form onSubmit={submit} className="flex flex-col gap-4">
      <Field
        label="Code from your authenticator app"
        required
        htmlFor="fresh-code"
        error={error}
      >
        <TextField
          id="fresh-code"
          value={code}
          onChange={setCode}
          inputMode="numeric"
          autoComplete="one-time-code"
          placeholder="123 456"
          maxLength={9}
          autoFocus
          disabled={busy}
          className="numeral max-w-40"
        />
      </Field>
      <div className="flex justify-end">
        <Button type="submit" variant="primary" disabled={busy || digits.length !== 6}>
          {busy ? "Sending…" : "Send"}
        </Button>
      </div>
    </form>
  );
}
