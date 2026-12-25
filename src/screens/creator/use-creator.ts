import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { bridge } from "@/bridge";
import {
  type CreatorStatus,
  type UnlockedSession,
  CreatorError,
  toCreatorError,
} from "@/bridge/creator";
import type { CatalogueListing } from "@/catalogue/types";
import { ownsListing } from "./creator-access";

export interface CreatorAccess {
  /** Null while it is not known, and for everybody who is no creator. */
  status: CreatorStatus | null;
  unlocked: boolean;
  trusted: boolean;
  owns: (listing: Pick<CatalogueListing, "id" | "creator" | "coOwners">) => boolean;
  /** Opens the dialog when the tools are locked. Answers whether they are open now. */
  unlock: () => Promise<boolean>;
  /**
   * Does something that needs the tools open. When the session has ended the dialog comes back,
   * and after unlocking the same thing is done; nothing typed is lost meanwhile.
   */
  run: <T>(task: () => Promise<T>) => Promise<T>;
  lock: () => void;
  dialogOpen: boolean;
  /** The dialog reports how it ended: the open session, or null when it was closed. */
  finishUnlock: (session: UnlockedSession | null) => void;
  /** Asks the server again, and answers what it said. */
  refresh: () => Promise<CreatorStatus | null>;
}

/** Whether creator tools are open, and opening them. `accountId` is a signed-in creator, or null. */
export function useCreator(accountId: string | null): CreatorAccess {
  const [status, setStatus] = useState<CreatorStatus | null>(null);
  const [ownIds, setOwnIds] = useState<ReadonlySet<string> | null>(null);
  const [dialogOpen, setDialogOpen] = useState(false);
  const waiting = useRef<((unlocked: boolean) => void)[]>([]);
  const accountRef = useRef(accountId);
  accountRef.current = accountId;
  const unlockedRef = useRef(false);
  const unlocked = Boolean(status?.unlocked);
  unlockedRef.current = unlocked;

  const refresh = useCallback(async () => {
    const asked = accountRef.current;
    if (!asked) return null;
    const found = await bridge.creator.status().catch(() => null);
    if (accountRef.current !== asked) return null;
    if (found) setStatus(found);
    return found;
  }, []);

  const finishUnlock = useCallback((session: UnlockedSession | null) => {
    const open = session !== null;
    unlockedRef.current = open;
    if (session) setStatus((prev) => (prev ? { ...prev, unlocked: session } : prev));
    setDialogOpen(false);
    for (const resolve of waiting.current.splice(0)) resolve(open);
  }, []);

  useEffect(() => {
    setStatus(null);
    setOwnIds(null);
    finishUnlock(null);
    if (accountId) void refresh();
  }, [accountId, refresh, finishUnlock]);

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

  const unlock = useCallback((): Promise<boolean> => {
    if (unlockedRef.current) return Promise.resolve(true);
    if (!accountRef.current) return Promise.resolve(false);
    setDialogOpen(true);
    return new Promise((resolve) => waiting.current.push(resolve));
  }, []);

  const run = useCallback(
    async <T,>(task: () => Promise<T>): Promise<T> => {
      const locked = () =>
        new CreatorError("CREATOR_LOCKED", "Creator tools are locked. Unlock them to go on.");
      if (!(await unlock())) throw locked();
      try {
        return await task();
      } catch (cause) {
        const error = toCreatorError(cause);
        if (error.code !== "CREATOR_LOCKED") throw error;
        // The event that says so may still be on its way.
        unlockedRef.current = false;
        if (!(await unlock())) throw error;
        return task();
      }
    },
    [unlock],
  );

  const lock = useCallback(() => {
    void bridge.creator.lock().catch(() => {});
  }, []);

  const owns = useCallback(
    (listing: Pick<CatalogueListing, "id" | "creator" | "coOwners">) =>
      ownsListing(status, ownIds, listing),
    [status, ownIds],
  );

  const trusted = (status?.unlocked?.creator ?? status?.creator)?.trusted === true;
  return useMemo(
    () => ({
      status,
      unlocked,
      trusted,
      owns,
      unlock,
      run,
      lock,
      dialogOpen,
      finishUnlock,
      refresh,
    }),
    [status, unlocked, trusted, owns, unlock, run, lock, dialogOpen, finishUnlock, refresh],
  );
}
