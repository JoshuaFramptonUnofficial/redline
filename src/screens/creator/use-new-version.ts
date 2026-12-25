import { useCallback, useEffect, useRef, useState } from "react";
import { bridge } from "@/bridge";
import {
  type CreatorBuild,
  type CreatorSubmission,
  type PickedModFile,
  type UploadResult,
  toCreatorError,
} from "@/bridge/creator";
import type { ListingKind } from "@/catalogue/types";
import { EMPTY_VERSION, type NewVersionDraft, stillChecking } from "./new-version-logic";
import type { CreatorAccess } from "./use-creator";

const POLL_MS = 4000;
/** These are about the code only: the file and the form stay as they are. */
const CODE_ERRORS = new Set(["INVALID_CODE", "TOTP_REQUIRED", "MFA_LOCKED", "CODE_REQUIRED"]);

export type UploadPhase = "sending" | "paused" | "failed" | "done";

interface OpenPanel {
  modId: string;
  kind: Exclude<ListingKind, "pack">;
  builds: CreatorBuild[];
}

export type NewVersionState = ReturnType<typeof useNewVersion>;

/** The new version being sent: its file, the form, and what the check said. */
export function useNewVersion(access: CreatorAccess) {
  const { run, trusted } = access;
  const [panel, setPanel] = useState<OpenPanel | null>(null);
  const [draft, setDraft] = useState<NewVersionDraft>(EMPTY_VERSION);
  const [file, setFile] = useState<PickedModFile | null>(null);
  const [phase, setPhase] = useState<UploadPhase | null>(null);
  const [sentBytes, setSentBytes] = useState(0);
  const [manifest, setManifest] = useState<UploadResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [askCode, setAskCode] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [submission, setSubmission] = useState<CreatorSubmission | null>(null);
  const handleRef = useRef<string | null>(null);
  handleRef.current = file?.handle ?? null;

  const fail = useCallback((cause: unknown) => {
    const failed = toCreatorError(cause);
    if (failed.code !== "CREATOR_LOCKED") setError(failed.message);
    return failed.code;
  }, []);

  const dropFile = useCallback(() => {
    setFile(null);
    setPhase(null);
    setSentBytes(0);
    setManifest(null);
  }, []);

  const close = useCallback(() => {
    setPanel(null);
    setDraft(EMPTY_VERSION);
    dropFile();
    setError(null);
    setAskCode(false);
    setCodeError(null);
    setSubmission(null);
    if (handleRef.current) void bridge.creator.forgetModFile().catch(() => {});
  }, [dropFile]);

  const signedIn = access.status !== null;
  useEffect(() => {
    if (!signedIn) close();
  }, [signedIn, close]);

  const start = useCallback(
    async (modId: string, kind: OpenPanel["kind"]) => {
      setBusy(true);
      try {
        const builds = await run(() => bridge.creator.listBuilds());
        setPanel({ modId, kind, builds });
        setDraft({
          ...EMPTY_VERSION,
          gameBuild: (builds.find((build) => build.latest) ?? builds[0])?.build ?? null,
        });
      } catch (cause) {
        fail(cause);
      } finally {
        setBusy(false);
      }
    },
    [fail, run],
  );

  useEffect(
    () =>
      bridge.creator.onUploadProgress((progress) => {
        if (progress.handle === handleRef.current) setSentBytes(progress.sentBytes);
      }),
    [],
  );

  const upload = useCallback(
    async (handle: string) => {
      setPhase("sending");
      setError(null);
      try {
        const result = await run(() => bridge.creator.uploadModFile(handle));
        if (handleRef.current !== handle) return;
        if (result.outcome === "cancelled") {
          dropFile();
          return;
        }
        setPhase(result.outcome);
        if (result.outcome === "done") {
          setManifest(result);
          const found = result.manifestVersion;
          if (found) setDraft((prev) => (prev.version.trim() ? prev : { ...prev, version: found }));
        }
      } catch (cause) {
        if (handleRef.current !== handle) return;
        if (fail(cause) === "FILE_CHANGED") dropFile();
        else setPhase("failed");
      }
    },
    [dropFile, fail, run],
  );

  const pick = useCallback(async () => {
    if (!panel) return;
    setError(null);
    try {
      const picked = await run(() => bridge.creator.pickModFile(panel.kind));
      if (!picked) return;
      dropFile();
      setFile(picked);
      handleRef.current = picked.handle;
      await upload(picked.handle);
    } catch (cause) {
      fail(cause);
    }
  }, [dropFile, fail, panel, run, upload]);

  const control = useCallback(
    (wish: "pause" | "cancel") => {
      if (!file) return;
      if (wish === "cancel" && phase !== "sending") {
        dropFile();
        void bridge.creator.forgetModFile().catch(() => {});
        return;
      }
      void bridge.creator.controlUpload(file.handle, wish).catch(() => {});
    },
    [dropFile, file, phase],
  );

  const send = useCallback(
    async (code?: string) => {
      if (!panel || !file || draft.gameBuild === null) return;
      // The code is asked for now, so it is fresh when it arrives.
      if (trusted && code === undefined) {
        setCodeError(null);
        setAskCode(true);
        return;
      }
      setBusy(true);
      setError(null);
      setCodeError(null);
      const { gameBuild } = draft;
      try {
        const sent = await run(() =>
          bridge.creator.sendVersion(panel.modId, {
            handle: file.handle,
            version: draft.version.trim(),
            gameBuild,
            ...(draft.notes.trim() ? { notes: draft.notes.trim() } : {}),
            rightsConfirmed: draft.rightsConfirmed,
            ...(code === undefined ? {} : { code }),
          }),
        );
        setAskCode(false);
        dropFile();
        setSubmission(sent);
      } catch (cause) {
        const failed = toCreatorError(cause);
        if (CODE_ERRORS.has(failed.code)) {
          setAskCode(true);
          setCodeError(code === undefined ? null : failed.message);
          return;
        }
        setAskCode(false);
        if (fail(failed).startsWith("UPLOAD_")) setPhase("failed");
      } finally {
        setBusy(false);
      }
    },
    [draft, dropFile, fail, file, panel, run, trusted],
  );

  const checkingId = submission && stillChecking(submission) ? submission.id : null;
  useEffect(() => {
    if (!checkingId) return;
    const timer = window.setInterval(() => {
      void bridge.creator
        .listSubmissions()
        .then((items) => {
          const found = items.find((item) => item.id === checkingId);
          if (found) setSubmission((prev) => (prev?.id === checkingId ? found : prev));
        })
        // A locked or offline moment only delays the news.
        .catch(() => {});
    }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [checkingId]);

  const takeBack = useCallback(async () => {
    if (!submission) return;
    setBusy(true);
    setError(null);
    try {
      await run(() => bridge.creator.cancelSubmission(submission.id));
      setSubmission({ ...submission, state: "cancelled" });
    } catch (cause) {
      fail(cause);
    } finally {
      setBusy(false);
    }
  }, [fail, run, submission]);

  return {
    panel,
    draft,
    change: (patch: Partial<NewVersionDraft>) => setDraft((prev) => ({ ...prev, ...patch })),
    file,
    phase,
    sentBytes,
    manifest,
    busy,
    error,
    askCode,
    codeError,
    closeCode: () => setAskCode(false),
    submission,
    /** Leaving now would lose a file or typed text. */
    dirty:
      panel !== null &&
      submission === null &&
      (file !== null || draft.version.trim() !== "" || draft.notes.trim() !== ""),
    start,
    pick,
    resume: () => (file ? upload(file.handle) : Promise.resolve()),
    pause: () => control("pause"),
    cancelUpload: () => control("cancel"),
    send,
    takeBack,
    close,
  };
}
