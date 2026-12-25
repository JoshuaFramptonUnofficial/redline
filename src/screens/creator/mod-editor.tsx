// Puts the editors into the mod page's places, and says above them what the creator should know.
import { X } from "lucide-react";
import { NoticeBar } from "@/parts/blocks";
import { IconButton } from "@/parts/controls";
import { formatShortDate } from "@/screens/mod-page/format";
import type { ModPageEditor } from "@/screens/mod-page";
import { ConflictDialog } from "./conflict-dialog";
import { newerValues } from "./edit-draft";
import { EditBar } from "./edit-bar";
import {
  EditAbout,
  EditHeader,
  EditNotes,
  EditPictures,
  EditVersionBuilds,
} from "./edit-fields";
import type { CreatorAccess } from "./use-creator";
import type { ModEdit } from "./use-mod-edit";

/** The page's editor while `modId` is being edited, or null. */
export function modPageEditor(
  modId: string,
  state: ModEdit,
  access: CreatorAccess,
): ModPageEditor | null {
  const { edit, problems, busy } = state;
  if (!edit || edit.modId !== modId) return null;
  const disabled = busy === "saving";
  const fields = {
    mod: edit.opened.mod,
    draft: edit.draft,
    problems,
    disabled,
    onChange: state.update,
  };
  return {
    header: <EditHeader {...fields} />,
    pictures: (
      <EditPictures
        {...fields}
        adding={busy === "pictures"}
        onAdd={() => void state.addPictures()}
      />
    ),
    about: (
      <EditAbout
        {...fields}
        canSetDonation={access.status?.creator?.canSetDonationLink === true}
      />
    ),
    notes: (version) =>
      edit.draft.versions[version] ? (
        <EditNotes
          version={version}
          draft={edit.draft.versions[version]}
          problem={problems[`version:${version}`]}
          disabled={disabled}
          onChange={(patch) => state.updateVersion(version, patch)}
        />
      ) : null,
    version: (version) =>
      edit.draft.versions[version] ? (
        <EditVersionBuilds
          version={version}
          draft={edit.draft.versions[version]}
          builds={edit.builds}
          onChange={(patch) => state.updateVersion(version, patch)}
        />
      ) : null,
    bar: (
      <EditBar
        words={state.words}
        changeCount={state.changes.length}
        hasProblems={Object.keys(problems).length > 0}
        saving={busy === "saving"}
        busy={busy !== null}
        onDiscard={state.discard}
        onDone={state.stop}
        onSave={() => void state.save()}
      />
    ),
  };
}

/** What went wrong, what was saved, and an edit that waits for review. */
export function ModEditNotices({ modId, state }: { modId: string; state: ModEdit }) {
  const { edit, error, notice, busy } = state;
  const waiting = edit?.modId === modId ? edit.opened.waitingEdit : null;
  const done = notice?.modId === modId ? notice.text : null;
  if (!error && !waiting && !done) return null;
  return (
    <div className="flex flex-col gap-2">
      {done ? (
        <NoticeBar
          tone="plain"
          role="status"
          trailing={<IconButton icon={X} label="Dismiss" onClick={state.dismissNotice} />}
        >
          {done}
        </NoticeBar>
      ) : null}
      {error ? (
        <NoticeBar trailing={<IconButton icon={X} label="Dismiss" onClick={state.dismissError} />}>
          {error}
        </NoticeBar>
      ) : null}
      {waiting ? (
        <NoticeBar
          tone="plain"
          role="status"
          detail="This page shows the mod as players see it now."
          action={
            waiting.state === "pulled"
              ? undefined
              : {
                  label: "Take back",
                  onClick: () => void state.cancelWaiting(),
                  disabled: busy !== null,
                }
          }
        >
          {`Your edit from ${formatShortDate(waiting.createdAt)} is waiting for review.`}
        </NoticeBar>
      ) : null}
    </div>
  );
}

export function ModEditConflict({ state }: { state: ModEdit }) {
  const { conflict, edit } = state;
  return (
    <ConflictDialog
      open={conflict !== null && edit !== null}
      values={conflict && edit ? newerValues(edit.opened.mod, conflict.mod, edit.draft) : []}
      onKeepMine={() => state.settleConflict(true)}
      onUseNewer={() => state.settleConflict(false)}
      onClose={() => state.settleConflict(true)}
    />
  );
}
