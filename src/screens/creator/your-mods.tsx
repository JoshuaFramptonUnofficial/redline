import { useCallback, useEffect, useState } from "react";
import { ChevronRight, ExternalLink, ImageOff, Lock } from "lucide-react";
import { bridge } from "@/bridge";
import {
  type CreatorModSummary,
  type CreatorSubmission,
  toCreatorError,
} from "@/bridge/creator";
import { EmptyState, NoticeBar } from "@/parts/blocks";
import { Button } from "@/parts/controls";
import { kindLabel, resolvePictureUrl } from "@/screens/browse";
import { canTakeBack, submissionWords, waitingSubmissions } from "./new-version-logic";
import { openPortal } from "./unlock-dialog";
import type { CreatorAccess } from "./use-creator";

export interface YourModsProps {
  access: CreatorAccess;
  /** The ids that have a page in Redline. */
  listedIds: ReadonlySet<string>;
  onOpenMod: (modId: string) => void;
}

/** The Account sheet's "Your mods": what the creator has, and what waits. */
export function YourMods({ access, listedIds, onOpenMod }: YourModsProps) {
  const { run, unlock, unlocked } = access;
  const [mods, setMods] = useState<CreatorModSummary[] | null>(null);
  const [submissions, setSubmissions] = useState<CreatorSubmission[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const [items, sent] = await Promise.all([
        bridge.creator.listMods(),
        bridge.creator.listSubmissions(),
      ]);
      setMods(items);
      setSubmissions(sent);
    } catch (cause) {
      const failed = toCreatorError(cause);
      if (failed.code !== "CREATOR_LOCKED") setError(failed.message);
    }
  }, []);

  useEffect(() => {
    if (unlocked) void load();
  }, [unlocked, load]);

  const takeBack = async (submissionId: string) => {
    setBusy(true);
    setError(null);
    try {
      await run(() => bridge.creator.cancelSubmission(submissionId));
      await load();
    } catch (cause) {
      const failed = toCreatorError(cause);
      if (failed.code !== "CREATOR_LOCKED") setError(failed.message);
    } finally {
      setBusy(false);
    }
  };

  if (!unlocked) {
    return (
      <EmptyState
        title="Creator tools are locked"
        action={{ label: "Unlock", onClick: () => void unlock() }}
      />
    );
  }
  return (
    <div className="flex flex-col gap-6">
      {error ? (
        <NoticeBar action={{ label: "Try again", onClick: () => void load() }}>{error}</NoticeBar>
      ) : null}
      {mods === null ? (
        error ? null : (
          <p role="status" className="text-body text-second">
            Loading your mods…
          </p>
        )
      ) : (
        <>
          <WaitingList
            submissions={waitingSubmissions(submissions)}
            busy={busy}
            onTakeBack={(id) => void takeBack(id)}
          />
          <ModRows mods={mods} listedIds={listedIds} onOpenMod={onOpenMod} />
        </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
        <p className="min-w-0 flex-1 basis-60 text-small text-second">
          New mods, packs, co-owners, deleting and your security settings are in the Creator Portal.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button variant="plain" icon={Lock} onClick={access.lock}>
            Lock
          </Button>
          <Button variant="plain" icon={ExternalLink} onClick={openPortal}>
            Open Creator Portal
          </Button>
        </div>
      </div>
    </div>
  );
}

const TYPE_WORDS: Record<CreatorSubmission["type"], string> = {
  new_listing: "New mod",
  new_version: "New version",
  listing_edit: "Edit",
  tool: "Tool",
  new_pack: "New pack",
  pack_update: "Pack update",
};

function WaitingList({
  submissions,
  busy,
  onTakeBack,
}: {
  submissions: readonly CreatorSubmission[];
  busy: boolean;
  onTakeBack: (submissionId: string) => void;
}) {
  if (submissions.length === 0) return null;
  return (
    <section className="flex flex-col gap-2">
      <h2 className="headline text-label tracking-label text-second">On the way</h2>
      <ul className="flex flex-col gap-2">
        {submissions.map((item) => (
          <li
            key={item.id}
            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-raised/40 px-4 py-3"
          >
            <div className="flex min-w-0 flex-1 basis-52 flex-col gap-0.5">
              <span className="text-body break-words text-text">
                {item.title ?? item.listingId ?? "Your mod"}
              </span>
              <span className="text-small text-second">
                {[TYPE_WORDS[item.type], item.version].filter(Boolean).join(" ")}.{" "}
                {submissionWords(item).text}
              </span>
            </div>
            {canTakeBack(item) ? (
              <Button variant="plain" disabled={busy} onClick={() => onTakeBack(item.id)}>
                Take back
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** The line under a mod's title. */
export function modFacts(mod: CreatorModSummary, listed: boolean): string {
  const facts = [
    kindLabel(mod.category, mod.kind),
    mod.latestVersion ?? "",
    mod.isOwner ? "" : "Co-owner",
    listed ? "" : mod.hidden ? "Hidden" : "Not in Redline yet",
  ];
  if (mod.openReportCount > 0) {
    facts.push(mod.openReportCount === 1 ? "1 open report" : `${mod.openReportCount} open reports`);
  }
  if (mod.waitingReviews > 0) {
    facts.push(mod.waitingReviews === 1 ? "1 waiting" : `${mod.waitingReviews} waiting`);
  }
  return facts.filter(Boolean).join(" · ");
}

export function ModRows({
  mods,
  listedIds,
  onOpenMod,
}: {
  mods: readonly CreatorModSummary[];
  listedIds: ReadonlySet<string>;
  onOpenMod: (modId: string) => void;
}) {
  if (mods.length === 0) {
    return (
      <EmptyState
        title="No mods yet"
        action={{ label: "Open Creator Portal", onClick: openPortal }}
      />
    );
  }
  return (
    <ul className="flex flex-col gap-2">
      {mods.map((mod) => {
        const listed = listedIds.has(mod.id);
        return (
          <li key={mod.id}>
            <button
              type="button"
              onClick={() => (listed ? onOpenMod(mod.id) : openPortal())}
              className="flex w-full cursor-pointer items-center gap-4 rounded-lg border border-line bg-raised/40 p-3 text-left transition-colors duration-(--time-state) hover:bg-raised-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
            >
              <Cover url={mod.coverUrl} />
              <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                <span className="truncate text-name font-medium text-text">{mod.title}</span>
                <span className="text-small text-second">{modFacts(mod, listed)}</span>
              </span>
              {listed ? (
                <ChevronRight className="size-4 shrink-0 text-second" aria-hidden="true" />
              ) : (
                <ExternalLink className="size-4 shrink-0 text-second" aria-hidden="true" />
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

function Cover({ url }: { url: string | null }) {
  const [failed, setFailed] = useState(false);
  const source = resolvePictureUrl(url ?? undefined);
  return (
    <span className="flex aspect-video w-24 shrink-0 items-center justify-center overflow-hidden rounded-md border border-line bg-window text-second">
      {source && !failed ? (
        <img
          src={source}
          alt=""
          draggable={false}
          onError={() => setFailed(true)}
          className="size-full object-cover"
        />
      ) : (
        <ImageOff className="size-4" aria-hidden="true" />
      )}
    </span>
  );
}
