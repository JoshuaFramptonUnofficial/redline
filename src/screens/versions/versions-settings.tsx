import { useState } from "react";
import { Check, FolderPlus, HardDriveDownload, MoreHorizontal, Pencil, TriangleAlert } from "lucide-react";
import type { KeptVersion } from "@/bridge/openrh";
import { Button, Confirm, IconButton, Menu, PathText, TextField } from "@/parts/controls";
import { formatBytes } from "@/screens/mod-page";
import type { GameVersions } from "./use-game-versions";
import { formatKeptDate, jobPercent, totalBytes, versionName } from "./versions-logic";

export interface VersionsSettingsProps {
  versions: GameVersions;
  gameRunning: boolean;
}

/** The "Game versions" group in Settings: keep one, add one, and what is there. */
export function VersionsSettings({ versions, gameRunning }: VersionsSettingsProps) {
  const [removing, setRemoving] = useState<KeptVersion | null>(null);
  const { snapshot, job, place, message } = versions;

  if (!snapshot.supported) {
    return (
      <p className="text-small text-second">
        Not on Linux yet: a kept version can&apos;t be started through Proton.
      </p>
    );
  }

  const percent = job ? jobPercent(job) : 0;

  return (
    <div className="flex flex-col gap-4">
      <p className="text-small text-second">
        Steam only has the newest version. Keep a copy of this one and you can still play it after
        an update, with the button beside Play.
      </p>

      {job ? (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between gap-4">
            <span className="text-body text-text">
              {job.phase === "copying" ? "Copying the game" : "Checking the files"}{" "}
              <span className="numeral text-second">{percent}%</span>
            </span>
            <Button variant="plain" onClick={versions.cancel}>
              Cancel
            </Button>
          </div>
          <div
            role="progressbar"
            aria-label={job.phase === "copying" ? "Copying the game" : "Checking the files"}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
            className="h-2 w-full overflow-hidden rounded-full bg-raised"
          >
            <div className="h-full rounded-full bg-second" style={{ width: `${percent}%` }} />
          </div>
        </div>
      ) : place ? (
        <div className="flex flex-col gap-3 rounded-lg border border-line bg-raised px-4 py-3">
          <div className="flex flex-col gap-0.5">
            <PathText path={place.folderDisplay} />
            <span className="flex items-center gap-1.5 text-small text-second">
              {place.enough ? null : (
                <TriangleAlert className="size-3.5 shrink-0 text-amber" aria-hidden="true" />
              )}
              Needs {formatBytes(place.neededBytes)}
              {place.freeBytes === null ? "" : `, ${formatBytes(place.freeBytes)} free`}
              {place.enough ? "" : ". Pick another drive."}
            </span>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="plain" onClick={versions.forgetPlace}>
              Cancel
            </Button>
            {place.enough ? (
              <Button variant="primary" disabled={gameRunning} onClick={() => void versions.keep()}>
                Copy here
              </Button>
            ) : (
              <Button variant="plain" onClick={() => void versions.pickPlace()}>
                Other folder
              </Button>
            )}
          </div>
        </div>
      ) : (
        <div className="flex flex-wrap items-center gap-3">
          <Button
            variant="plain"
            icon={HardDriveDownload}
            disabled={gameRunning}
            onClick={() => void versions.pickPlace()}
          >
            Keep this version
          </Button>
          <Button variant="plain" icon={FolderPlus} onClick={() => void versions.addExisting()}>
            Add a folder
          </Button>
          {gameRunning ? (
            <span className="text-small text-second">Close the game first.</span>
          ) : null}
        </div>
      )}

      {message ? (
        <p role="status" className="text-small text-text">
          {message}
        </p>
      ) : null}

      {snapshot.kept.length > 0 ? (
        <ul className="flex flex-col divide-y divide-line border-t border-line">
          {snapshot.kept.map((kept) => (
            <KeptRow
              key={kept.id}
              kept={kept}
              versions={versions}
              onRemove={() => setRemoving(kept)}
            />
          ))}
        </ul>
      ) : null}
      {snapshot.kept.length > 1 ? (
        <p className="numeral text-small text-second">
          {snapshot.kept.length} versions · {formatBytes(totalBytes(snapshot.kept))}
        </p>
      ) : null}

      <div className="flex flex-wrap items-center justify-between gap-4 border-t border-line pt-4">
        <p className="min-w-0 flex-1 text-small text-second">
          All versions share your mods and saves. Redline copies your saves aside before each start
          of a kept version.
        </p>
        <Button variant="plain" onClick={versions.openSaveCopies}>
          Copied saves
        </Button>
      </div>

      <Confirm
        title={`Remove ${removing ? versionName(removing) : ""}?`}
        open={removing !== null}
        confirmLabel={removing?.copied && removing.available ? "Delete" : "Remove"}
        cancelLabel="Cancel"
        onConfirm={() => {
          if (removing) void versions.remove(removing.id);
          setRemoving(null);
        }}
        onCancel={() => setRemoving(null)}
      >
        {removing?.copied && removing.available
          ? `This deletes the copy, ${formatBytes(removing.sizeBytes)}. Steam can't give you this version back.`
          : "It only leaves the list. The folder stays where it is."}
      </Confirm>
    </div>
  );
}

function KeptRow({
  kept,
  versions,
  onRemove,
}: {
  kept: KeptVersion;
  versions: GameVersions;
  onRemove: () => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const busy = versions.job !== null;
  const picked = versions.snapshot.playTarget === kept.id;
  const facts = [
    kept.name && kept.build !== null ? String(kept.build) : "",
    formatKeptDate(kept.keptAt),
    formatBytes(kept.sizeBytes),
  ].filter(Boolean);

  function finishRename() {
    if (draft !== null && draft.trim() !== (kept.name ?? "")) void versions.rename(kept.id, draft);
    setDraft(null);
  }

  return (
    <li className="flex items-center gap-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        {draft === null ? (
          <span className="flex items-center gap-2 text-body text-text">
            <span className="min-w-0 break-words">{versionName(kept)}</span>
            <IconButton
              icon={Pencil}
              label="Rename"
              disabled={busy}
              onClick={() => setDraft(kept.name ?? "")}
              className="-my-2 size-7"
            />
            {picked ? (
              <span className="flex shrink-0 items-center gap-1 text-small text-second">
                <Check className="size-3.5" aria-hidden="true" />
                Play starts this
              </span>
            ) : null}
          </span>
        ) : (
          <TextField
            value={draft}
            onChange={setDraft}
            autoFocus
            maxLength={40}
            aria-label="Name"
            placeholder={kept.build === null ? "Name" : String(kept.build)}
            onBlur={finishRename}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.currentTarget.blur();
              if (event.key === "Escape") {
                event.stopPropagation();
                setDraft(null);
              }
            }}
          />
        )}
        <span className="numeral text-small text-second">{facts.join(" · ")}</span>
        <span className="flex items-start gap-1.5 text-small break-all text-second">
          {kept.available ? null : (
            <TriangleAlert className="mt-px size-3.5 shrink-0 text-amber" aria-label="Not there" />
          )}
          {kept.folderDisplay}
        </span>
      </div>
      <Menu
        trigger={<IconButton icon={MoreHorizontal} label="More" disabled={busy} />}
        items={[
          ...(picked
            ? [{ id: "steam", label: "Play Steam's version" }]
            : kept.available
              ? [{ id: "play", label: "Play this one" }]
              : []),
          kept.available
            ? { id: "open", label: "Open folder" }
            : { id: "find", label: "Find its folder" },
          ...(kept.available && kept.copied ? [{ id: "check", label: "Check files" }] : []),
          { id: "remove", label: "Remove", danger: true },
        ]}
        onSelect={(id) => {
          if (id === "play") void versions.select(kept.id);
          else if (id === "steam") void versions.select("steam");
          else if (id === "find") void versions.find(kept.id);
          else if (id === "open") versions.openFolder(kept.id);
          else if (id === "check") void versions.check(kept.id);
          else onRemove();
        }}
      />
    </li>
  );
}
