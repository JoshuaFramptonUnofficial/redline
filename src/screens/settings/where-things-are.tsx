import { useCallback, useEffect, useState } from "react";
import type { WhereThingsAre, WinePrefixPickResult } from "@/bridge/types";
import { CopyLine, NoticeBar } from "@/parts/blocks";
import { Button } from "@/parts/controls";
import { describePrefixPick } from "@/screens/first-run";

export interface WhereThingsAreProps {
  load: () => Promise<WhereThingsAre>;
  onPickPrefix: () => Promise<WinePrefixPickResult>;
  onOpenGameFolder: () => void;
  onOpenModsFolder: () => void;
}

/** The inside of the Linux-only "Where things are" group in Settings. */
export function WhereThingsAreContent({
  load,
  onPickPrefix,
  onOpenGameFolder,
  onOpenModsFolder,
}: WhereThingsAreProps) {
  const [places, setPlaces] = useState<WhereThingsAre | null>(null);
  const [picking, setPicking] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setPlaces(await load());
    } catch {
      setPlaces(null);
    }
  }, [load]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  async function handlePick() {
    setPicking(true);
    setNote(null);
    try {
      const result = await onPickPrefix();
      setNote(describePrefixPick(result));
      if (result.outcome === "found") await refresh();
    } catch (err) {
      setNote(typeof err === "string" ? err : err instanceof Error ? err.message : String(err));
    } finally {
      setPicking(false);
    }
  }

  return (
    <>
      <CopyLine label="Game folder" value={places?.gameFolder ?? null} onOpen={onOpenGameFolder} />
      <CopyLine
        label="Mods folder"
        value={places?.modsFolder ?? null}
        emptyText="Start the game once so it makes this folder."
        onOpen={onOpenModsFolder}
      />
      <CopyLine label="Redline config folder" value={places?.redlineConfigFolder ?? null} />
      <CopyLine label="Redline data folder" value={places?.redlineDataFolder ?? null} />
      {places?.windowsPath ? (
        <CopyLine label="Windows-style path" value={places.windowsPath} />
      ) : null}
      <div className="flex flex-col items-start gap-3 border-t border-line pt-4">
        <Button variant="plain" onClick={() => void handlePick()} disabled={picking}>
          Choose a different Wine prefix
        </Button>
        {note ? (
          <NoticeBar role="status" tone="plain" className="w-full">
            {note}
          </NoticeBar>
        ) : null}
      </div>
    </>
  );
}
