import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "@/bridge";
import { type CreatorStatus, CreatorError, toCreatorError } from "@/bridge/creator";
import type { CatalogueListing } from "@/catalogue/types";
import { ownsListing } from "./creator-access";

export interface CreatorAccess {
  /** Null while it is not known, and for everybody who is no creator. */
  status: CreatorStatus | null;
  unlocked: boolean;
  trusted: boolean;
  owns: (listing: Pick<CatalogueListing, "id" | "creator" | "coOwners">) => boolean;
  /** Why the tools did not open the last time, or null. */
  problem: CreatorError | null;
  /** Opens the tools, and shows why when they do not. Answers whether they are open now. */
  open: () => Promise<boolean>;
  /**
   * Does something that needs the tools open. When the session has ended it is opened again and
   * the same thing is done; nothing typed is lost meanwhile.
   */
  run: <T>(task: () => Promise<T>) => Promise<T>;
  dialogOpen: boolean;
  closeDialog: () => void;
}

/**
 * Creator tools open by themselves for a signed-in creator, and again when their session ends.
 * `accountId` is a signed-in creator, or null.
 */
export function useCreator(accountId: string | null): CreatorAccess {
  const [status, setStatus] = useState<CreatorStatus | null>(null);
  const [ownIds, setOwnIds] = useState<ReadonlySet<string> | null>(null);
  const [problem, setProblem] = useState<CreatorError | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const opening = useRef<Promise<CreatorError | null> | null>(null);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const unlockedRef = useRef(false);
  const unlocked = Boolean(status?.unlocked);
  unlockedRef.current = unlocked;

  /** One opening at a time, whoever asks. Answers what went wrong, or null. */
  const openOnce = useCallback((): Promise<CreatorError | null> => {
    if (unlockedRef.current) return Promise.resolve(null);
    if (opening.current) return opening.current;
    const asked = accountRef.current;
    const attempt = bridge.creator.open().then(
      (session) => {
        if (accountRef.current !== asked) {
          return new CreatorError("SIGNIN_REQUIRED", "Sign in with Discord first.");
        }
        unlockedRef.current = true;
        setProblem(null);
        setDialogOpen(false);
        setStatus((prev) => (prev ? { ...prev, unlocked: session } : prev));
        return null;
      },
      (cause: unknown) => {
        const failed = toCreatorError(cause);
        if (accountRef.current === asked) setProblem(failed);
        return failed;
      },
    );
    opening.current = attempt;
    void attempt.finally(() => {
      if (opening.current === attempt) opening.current = null;
    });
    return attempt;
  }, []);

  useEffect(() => {
    setStatus(null);
    setOwnIds(null);
    setProblem(null);
    setDialogOpen(false);
    opening.current = null;
    if (!accountId) return;
    void bridge.creator
      .status()
      .then((found) => {
        if (accountRef.current === accountId) setStatus(found);
      })
      .catch(() => {});
  }, [accountId]);

  const isCreator = Boolean(status?.creator);
  useEffect(() => {
    if (isCreator && !unlocked && !problem) void openOnce();
  }, [isCreator, unlocked, problem, openOnce]);

  useEffect(
    () =>
      bridge.creator.onLocked(() => {
        unlockedRef.current = false;
        setStatus((prev) => (prev ? { ...prev, unlocked: null } : prev));
      }),
    [],
  );

  useEffect(() => {
    if (!unlocked) return;
    let stale = false;
    void bridge.creator
      .listMods()
      .then((mods) => {
        if (!stale) setOwnIds(new Set(mods.map((mod) => mod.id)));
      })
      .catch(() => {});
    return () => {
      stale = true;
    };
  }, [unlocked]);

  const open = useCallback(async (): Promise<boolean> => {
    if (!accountRef.current) return false;
    const failed = await openOnce();
    if (failed) setDialogOpen(true);
    return failed === null;
  }, [openOnce]);

  const run = useCallback(
    async <T,>(task: () => Promise<T>): Promise<T> => {
      if (!(await open())) {
        throw new CreatorError("CREATOR_LOCKED", "Creator tools are closed right now. Try again.");
      }
      try {
        return await task();
      } catch (cause) {
        const error = toCreatorError(cause);
        if (error.code !== "CREATOR_LOCKED") throw error;
        // The event that says so may still be on its way.
        unlockedRef.current = false;
        if (!(await open())) throw error;
        return task();
      }
    },
    [open],
  );

  const closeDialog = useCallback(() => setDialogOpen(false), []);

  const owns = useCallback(
    (listing: Pick<CatalogueListing, "id" | "creator" | "coOwners">) =>
      ownsListing(status, ownIds, listing),
    [status, ownIds],
  );

  const trusted = (status?.unlocked?.creator ?? status?.creator)?.trusted === true;
  return useMemo(
    () => ({ status, unlocked, trusted, owns, problem, open, run, dialogOpen, closeDialog }),
    [status, unlocked, trusted, owns, problem, open, run, dialogOpen, closeDialog],
  );
}
