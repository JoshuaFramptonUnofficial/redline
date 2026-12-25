import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "@/bridge";
import {
  type CreatorBuild,
  type CreatorMod,
  type OpenedMod,
  type SavedMod,
  toCreatorError,
} from "@/bridge/creator";
import {
  type ModDraft,
  type SaveStep,
  type VersionDraft,
  MAX_PICTURES,
  barWords,
  doneWords,
  draftFrom,
  findProblems,
  listChanges,
  planSave,
  rebaseDraft,
} from "./edit-draft";
import type { CreatorAccess } from "./use-creator";

export interface OpenEdit {
  modId: string;
  opened: OpenedMod;
  draft: ModDraft;
  builds: CreatorBuild[];
}

export type ModEdit = ReturnType<typeof useModEdit>;

function sendStep(modId: string, step: SaveStep, revision: string): Promise<SavedMod> {
  switch (step.kind) {
    case "version":
      return bridge.creator.saveVersion(modId, step.version, { revision, ...step.changes });
    case "pictures":
      return bridge.creator.savePictures(modId, revision, step.order);
    case "mod":
      return bridge.creator.saveMod(modId, {
        revision,
        ...(step.direct ? { direct: step.direct } : {}),
        ...(step.review ? { review: step.review } : {}),
      });
  }
}

/** The part of the draft a step has saved is no change any more, however the server wrote it down. */
function afterStep(step: SaveStep, before: CreatorMod, saved: CreatorMod, draft: ModDraft): ModDraft {
  const next = rebaseDraft(before, saved, draft);
  const stored = draftFrom(saved);
  if (step.kind === "version") next.versions[step.version] = stored.versions[step.version];
  if (step.kind === "pictures") next.pictures = stored.pictures;
  return next;
}

/** One mod being edited on its page. The typed text lives here, through a lock and a conflict. */
export function useModEdit(access: CreatorAccess, onSaved: () => void) {
  const { run, trusted } = access;
  const [edit, setEdit] = useState<OpenEdit | null>(null);
  const [busy, setBusy] = useState<"opening" | "saving" | "pictures" | "cancelling" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ modId: string; text: string } | null>(null);
  const [conflict, setConflict] = useState<{ mod: CreatorMod; revision: string } | null>(null);
  const editRef = useRef(edit);
  editRef.current = edit;
  const busyRef = useRef(false);

  const change = useCallback((next: (current: OpenEdit) => OpenEdit) => {
    setEdit((current) => (current ? next(current) : current));
  }, []);

  /** One thing at a time; a failure is shown and changes nothing that was typed. */
  const work = useCallback(async (kind: NonNullable<typeof busy>, task: () => Promise<void>) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(kind);
    setError(null);
    try {
      await task();
    } catch (cause) {
      const failed = toCreatorError(cause);
      // Closing the unlock dialog is an answer, not a problem.
      if (failed.code !== "CREATOR_LOCKED") setError(failed.message);
    } finally {
      busyRef.current = false;
      setBusy(null);
    }
  }, []);

  const start = useCallback(
    (modId: string) =>
      work("opening", async () => {
        setNotice(null);
        const [opened, builds] = await run(() =>
          Promise.all([
            bridge.creator.openMod(modId),
            bridge.creator.listBuilds().catch(() => [] as CreatorBuild[]),
          ]),
        );
        setConflict(null);
        setEdit({ modId, opened, draft: draftFrom(opened.mod), builds });
      }),
    [run, work],
  );

  const stop = useCallback(() => {
    setEdit(null);
    setConflict(null);
    setError(null);
  }, []);

  const signedIn = access.status !== null;
  useEffect(() => {
    if (signedIn) return;
    stop();
    setNotice(null);
  }, [signedIn, stop]);

  const update = useCallback(
    (patch: Partial<ModDraft>) =>
      change((current) => ({ ...current, draft: { ...current.draft, ...patch } })),
    [change],
  );

  const updateVersion = useCallback(
    (version: string, patch: Partial<VersionDraft>) =>
      change((current) => ({
        ...current,
        draft: {
          ...current.draft,
          versions: {
            ...current.draft.versions,
            [version]: { ...current.draft.versions[version], ...patch },
          },
        },
      })),
    [change],
  );

  const discard = useCallback(() => {
    setError(null);
    change((current) => ({ ...current, draft: draftFrom(current.opened.mod) }));
  }, [change]);

  const addPictures = useCallback(
    () =>
      work("pictures", async () => {
        const room = MAX_PICTURES - (editRef.current?.draft.pictures.length ?? MAX_PICTURES);
        const added = await run(() => bridge.creator.addPictures(room));
        change((current) => ({
          ...current,
          draft: {
            ...current.draft,
            pictures: [
              ...current.draft.pictures,
              ...added.pictures.map(({ key, previewDataUrl }) => ({ key, preview: previewDataUrl })),
            ].slice(0, MAX_PICTURES),
          },
        }));
        if (added.problem) setError(added.problem.message);
      }),
    [change, run, work],
  );

  const save = useCallback(
    () =>
      work("saving", async () => {
        const started = editRef.current;
        if (!started) return;
        const { modId } = started;
        let { opened, draft } = started;
        const words = doneWords(listChanges(opened.mod, draft, trusted));
        try {
          for (const step of planSave(opened.mod, draft, trusted)) {
            const { revision } = opened;
            const saved = await run(() => sendStep(modId, step, revision));
            draft = afterStep(step, opened.mod, saved.mod, draft);
            opened = { ...opened, mod: saved.mod, revision: saved.revision };
          }
        } catch (cause) {
          const failed = toCreatorError(cause);
          change((current) => ({ ...current, opened, draft }));
          if (failed.code !== "EDIT_CONFLICT") throw failed;
          setConflict(failed.conflict ?? (await run(() => bridge.creator.openMod(modId))));
          return;
        }
        setEdit(null);
        setNotice({ modId, text: words });
        onSaved();
      }),
    [change, onSaved, run, trusted, work],
  );

  /** Goes on from the newer copy, with or without what was typed. Nothing is sent by this. */
  const settleConflict = useCallback(
    (keepMine: boolean) => {
      if (!conflict) return;
      change((current) => ({
        ...current,
        opened: { ...current.opened, ...conflict },
        draft: keepMine
          ? rebaseDraft(current.opened.mod, conflict.mod, current.draft)
          : draftFrom(conflict.mod),
      }));
      setConflict(null);
    },
    [change, conflict],
  );

  const cancelWaiting = useCallback(
    () =>
      work("cancelling", async () => {
        const waiting = editRef.current?.opened.waitingEdit;
        if (!waiting) return;
        await run(() => bridge.creator.cancelSubmission(waiting.id));
        change((current) => ({ ...current, opened: { ...current.opened, waitingEdit: null } }));
      }),
    [change, run, work],
  );

  const changes = useMemo(
    () => (edit ? listChanges(edit.opened.mod, edit.draft, trusted) : []),
    [edit, trusted],
  );
  const problems = useMemo(() => (edit ? findProblems(edit.opened.mod, edit.draft) : {}), [edit]);

  return {
    edit,
    busy,
    error,
    notice,
    conflict,
    changes,
    problems,
    words: barWords(changes),
    dirty: changes.length > 0,
    start,
    stop,
    update,
    updateVersion,
    discard,
    addPictures,
    save,
    settleConflict,
    cancelWaiting,
    dismissNotice: () => setNotice(null),
    dismissError: () => setError(null),
  };
}
