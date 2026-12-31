import { countUse, type Feature } from "@/count-use";
import { useCallback, useEffect, useState } from "react";
import type {
  PickedPlace,
  VersionJob,
  VersionResult,
  VersionsBridge,
  VersionsSnapshot,
} from "@/bridge/openrh";
import { describeCheck, EMPTY_VERSIONS } from "./versions-logic";

export type ReadyPlace = Extract<PickedPlace, { outcome: "ready" }>;

export interface GameVersions {
  snapshot: VersionsSnapshot;
  job: VersionJob | null;
  /** The place picked for the next copy, waiting for the player's yes. */
  place: ReadyPlace | null;
  /** The last thing that went wrong, or a result to read. */
  message: string | null;
  refresh(): Promise<void>;
  pickPlace(): Promise<void>;
  forgetPlace(): void;
  keep(): Promise<void>;
  cancel(): void;
  addExisting(): Promise<void>;
  check(id: string): Promise<void>;
  remove(id: string): Promise<void>;
  rename(id: string, name: string): Promise<void>;
  find(id: string): Promise<void>;
  select(target: string): Promise<void>;
  openFolder(id: string): void;
  openSaveCopies(): void;
}

function words(error: unknown): string {
  return typeof error === "string" ? error : "That did not work. Try again.";
}

/** Kept game versions. Lives in the shell, so a copy goes on when Settings is closed. */
export function useGameVersions(bridge: VersionsBridge): GameVersions {
  const [snapshot, setSnapshot] = useState<VersionsSnapshot>(EMPTY_VERSIONS);
  const [job, setJob] = useState<VersionJob | null>(null);
  const [place, setPlace] = useState<ReadyPlace | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      const next = await bridge.list();
      setSnapshot(next);
      setJob(next.job);
    } catch {
      // Without an answer the picker beside Play simply stays as it is.
    }
  }, [bridge]);

  useEffect(() => {
    void refresh();
    return bridge.onProgress(setJob);
  }, [bridge, refresh]);

  /** Runs one call and shows what came of it. */
  const run = useCallback(async (call: Promise<VersionResult>, use?: Feature) => {
    setMessage(null);
    try {
      const result = await call;
      setSnapshot(result.snapshot);
      if (result.outcome === "failed") setMessage(result.reason);
      else if (use && result.outcome === "done") countUse(use);
    } catch (error) {
      setMessage(words(error));
    } finally {
      setJob(null);
    }
  }, []);

  const open = useCallback((call: Promise<void>) => {
    setMessage(null);
    call.catch((error) => setMessage(words(error)));
  }, []);

  return {
    snapshot,
    job,
    place,
    message,
    refresh,
    async pickPlace() {
      setMessage(null);
      setPlace(null);
      try {
        const picked = await bridge.pickPlace();
        if (picked.outcome === "ready") setPlace(picked);
        else if (picked.outcome === "invalid") setMessage(picked.reason);
      } catch (error) {
        setMessage(words(error));
      }
    },
    forgetPlace: () => setPlace(null),
    async keep() {
      setPlace(null);
      setJob({ phase: "copying", id: null, doneBytes: 0, totalBytes: 0 });
      await run(bridge.keep(), "version_kept");
    },
    cancel: () => void bridge.cancel(),
    addExisting: () => run(bridge.addExisting(), "version_added"),
    async check(id) {
      setMessage(null);
      setJob({ phase: "checking", id, doneBytes: 0, totalBytes: 0 });
      try {
        setMessage(describeCheck(await bridge.check(id)));
      } catch (error) {
        setMessage(words(error));
      } finally {
        setJob(null);
      }
    },
    remove: (id) => run(bridge.remove(id)),
    rename: (id, name) => run(bridge.rename(id, name)),
    find: (id) => run(bridge.find(id)),
    select: (target) => run(bridge.select(target)),
    openFolder: (id) => open(bridge.openFolder(id)),
    openSaveCopies: () => open(bridge.openSaveCopies()),
  };
}
