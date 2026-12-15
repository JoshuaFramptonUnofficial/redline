import { useEffect, useRef, useState, type ReactNode } from "react";
import { bridge } from "@/bridge";
import type { StatusLevel } from "@/catalogue/types";
import { cn } from "@/lib/utils";
import backdropUrl from "./backdrop.png";
import { BlurredBackdrop } from "./blurred-backdrop";
import type { FrameNotice } from "./notice";
import { NoticesDialog } from "./notices-dialog";
import { NavStrip, type PageEntry } from "./nav-strip";
import { PlayDisc } from "./play-disc";
import { TitleBar } from "./title-bar";

const PUSH_EXIT_MS = 180;

export interface FramePlayProps {
  ready: boolean;
  running?: boolean;
  stopping?: boolean;
  stopFailed?: boolean;
  warning?: boolean;
  warningLabel?: string;
  onPlay(): void;
  onStop?(): void;
}

export interface FrameProps {
  pages: PageEntry[];
  active: string;
  onNavigate(id: string): void;
  onSettings?(): void;
  notice?: { level: StatusLevel; message: string } | null;
  /** Every active notice, most severe first. Overrides `notice` and makes the pill open a list. */
  notices?: readonly FrameNotice[];
  /** Hides a dismissible notice for the session. */
  onDismissNotice?(id: string): void;
  offline?: boolean;
  offlineText?: string;
  play: FramePlayProps;
  playMenu?: ReactNode;
  glass?: boolean;
  /** Optional mod cover picture, baked onto a small blurred dark canvas behind the gutters. */
  backdrop?: string | null;
  pushed?: ReactNode;
  className?: string;
  children?: ReactNode;
}

export function Frame({
  pages,
  active,
  onNavigate,
  onSettings,
  notice,
  notices,
  onDismissNotice,
  offline = false,
  offlineText,
  play,
  playMenu,
  glass = true,
  backdrop,
  pushed,
  className,
  children,
}: FrameProps) {
  useEffect(() => {
    document.documentElement.dataset.glass = glass ? "on" : "off";
  }, [glass]);

  const [noticesOpen, setNoticesOpen] = useState(false);
  // The list closes by itself once the last notice is gone.
  const noticeTotal = notices?.length ?? 0;
  useEffect(() => {
    if (noticeTotal === 0) setNoticesOpen(false);
  }, [noticeTotal]);

  // A window with no frame of its own runs a few pixels past the screen's edges when it is
  // maximised, which would hide the page's margin on the right and at the bottom.
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let cancelled = false;
    void bridge.window.maximized().then((value) => {
      if (!cancelled) setMaximized(value);
    });
    const stop = bridge.window.onMaximizedChange((value) => {
      if (!cancelled) setMaximized(value);
    });
    return () => {
      cancelled = true;
      stop();
    };
  }, []);

  // Keep the closing pushed page and its backdrop mounted briefly so closing animates out smoothly.
  const hasPushed = Boolean(pushed);
  const lastPushedRef = useRef<{ node: ReactNode; backdrop: string | null } | null>(null);
  const [exitingPushed, setExitingPushed] = useState<{
    node: ReactNode;
    backdrop: string | null;
  } | null>(null);

  useEffect(() => {
    if (hasPushed) {
      lastPushedRef.current = { node: pushed, backdrop: backdrop ?? null };
      setExitingPushed((current) => (current === null ? current : null));
      return;
    }

    const closing = lastPushedRef.current;
    if (!closing) return;
    lastPushedRef.current = null;
    setExitingPushed(closing);
    const timer = window.setTimeout(() => {
      setExitingPushed(null);
    }, PUSH_EXIT_MS);
    return () => window.clearTimeout(timer);
  }, [hasPushed, pushed, backdrop]);

  const activeBackdrop = hasPushed ? (backdrop ?? null) : (exitingPushed?.backdrop ?? null);
  const showModBackdrop = Boolean(backdrop) && glass && hasPushed;
  const exitingHadBackdrop = Boolean(exitingPushed?.backdrop) && glass;

  return (
    <div
      className={cn(
        "relative grid h-screen w-screen grid-cols-[var(--strip-width)_minmax(0,1fr)] grid-rows-[var(--bar-height)_minmax(0,1fr)] overflow-hidden bg-window",
        className,
      )}
    >
      {/* The picture is small and already dark; stretched to the window it is soft without
          a live blur, which would be redrawn on every frame of a resize. */}
      {glass ? (
        <>
          <img
            src={backdropUrl}
            alt=""
            aria-hidden="true"
            draggable={false}
            className="pointer-events-none absolute inset-0 z-0 h-full w-full object-cover select-none"
          />
          {activeBackdrop ? (
            <BlurredBackdrop
              src={activeBackdrop}
              className={!hasPushed ? "opacity-0" : undefined}
            />
          ) : null}
        </>
      ) : null}

      <TitleBar
        notice={notice}
        notices={notices}
        onOpenNotices={notices ? () => setNoticesOpen(true) : undefined}
        offline={offline}
        offlineText={offlineText}
        className="relative z-20 col-span-2"
      />

      <NavStrip
        pages={pages}
        active={active}
        onNavigate={onNavigate}
        onSettings={onSettings}
        className="relative z-10"
      />

      <div
        className={cn(
          "relative z-10 min-h-0 min-w-0 pr-2 pb-2",
          maximized && "pr-4 pb-4",
        )}
      >
        <div
          className={cn(
            "relative h-full w-full overflow-hidden rounded-tr-2xl rounded-br-2xl rounded-bl-2xl transition-colors duration-(--time-move) ease-(--ease-out)",
            showModBackdrop ? "bg-transparent" : "bg-card",
          )}
        >
          <main
            inert={hasPushed ? true : undefined}
            aria-hidden={hasPushed || undefined}
            className={cn(
              "h-full w-full overflow-y-auto p-6 transition-opacity duration-(--time-move) ease-(--ease-out)",
              showModBackdrop && "invisible opacity-0",
            )}
          >
            <div key={active} className="motion-screen-in min-h-full">
              {children}
            </div>
          </main>

          {hasPushed ? (
            <div
              className={cn(
                "motion-push-in absolute inset-0 z-10 overflow-y-auto p-6",
                showModBackdrop
                  ? "bg-linear-to-b from-window/10 via-window/35 to-window/85"
                  : "bg-card",
              )}
            >
              {pushed}
            </div>
          ) : exitingPushed ? (
            <div
              aria-hidden="true"
              className={cn(
                "motion-push-out pointer-events-none absolute inset-0 z-10 overflow-y-auto p-6",
                exitingHadBackdrop
                  ? "bg-linear-to-b from-window/10 via-window/35 to-window/85"
                  : "bg-card",
              )}
            >
              {exitingPushed.node}
            </div>
          ) : null}

          <div className="pointer-events-none absolute right-6 bottom-6 z-20 flex items-center gap-2">
            {playMenu ? <div className="pointer-events-auto">{playMenu}</div> : null}
            <div className="pointer-events-auto">
              <PlayDisc
                ready={play.ready}
                running={play.running}
                stopping={play.stopping}
                stopFailed={play.stopFailed}
                warning={play.warning}
                warningLabel={play.warningLabel}
                onClick={play.onPlay}
                onStop={play.onStop}
              />
            </div>
          </div>
        </div>
      </div>

      {notices ? (
        <NoticesDialog
          open={noticesOpen}
          notices={notices}
          onClose={() => setNoticesOpen(false)}
          onDismiss={(id) => onDismissNotice?.(id)}
        />
      ) : null}
    </div>
  );
}
