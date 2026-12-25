import { useEffect, useState } from "react";
import { CloudOff } from "lucide-react";
import { bridge } from "@/bridge";
import type { StatusLevel } from "@/catalogue/types";
import { cn } from "@/lib/utils";
import { Badge, HoverText } from "@/parts/controls";
import type { FrameNotice } from "./notice";
import { NoticePill } from "./notice-pill";
import { Wordmark } from "./wordmark";

export interface TitleBarProps {
  notice?: { level: StatusLevel; message: string } | null;
  /** Every active notice, most severe first; the pill shows the first and a count of the rest. */
  notices?: readonly FrameNotice[];
  /** Opens the list of every notice when the pill is pressed. */
  onOpenNotices?: () => void;
  offline?: boolean;
  offlineText?: string;
  showWordmark?: boolean;
  /** What the Close button does; closes the window when not given. */
  onCloseWindow?: () => void;
  className?: string;
}

const DEFAULT_OFFLINE_TEXT = "The mods list is out of date.";

export function TitleBar({
  notice: singleNotice,
  notices,
  onOpenNotices,
  offline = false,
  offlineText,
  showWordmark = true,
  onCloseWindow = () => void bridge.window.close(),
  className,
}: TitleBarProps) {
  const [drawsButtons, setDrawsButtons] = useState(false);
  const [maximized, setMaximized] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void bridge.window.drawsButtons().then((draws) => {
      if (!cancelled) setDrawsButtons(draws);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    if (!drawsButtons) return;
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
  }, [drawsButtons]);

  const notice = notices ? (notices[0] ?? null) : (singleNotice ?? null);
  const noticeCount = notices?.length ?? (notice ? 1 : 0);
  const hasNotice = notice != null && notice.message.trim().length > 0;

  return (
    <header
      data-tauri-drag-region
      className={cn("flex h-(--bar-height) w-full items-center bg-glass-bar glass", className)}
    >
      {/* `deep` lets pointer-down on the wordmark text or its line drag the window. */}
      {showWordmark ? (
        <div data-tauri-drag-region="deep" className="flex h-full shrink-0 items-center pl-3">
          <Wordmark />
        </div>
      ) : null}

      {hasNotice && onOpenNotices ? (
        <button
          type="button"
          aria-label={noticeCount > 1 ? `Show all ${noticeCount} notices` : "Show the notice"}
          onClick={onOpenNotices}
          className="ml-4 flex min-w-0 shrink cursor-pointer items-center gap-2 rounded-full focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
        >
          <NoticePill level={notice.level} message={notice.message} className="shrink" />
          {noticeCount > 1 ? <Badge count={noticeCount} /> : null}
        </button>
      ) : hasNotice ? (
        <NoticePill level={notice.level} message={notice.message} className="ml-4 shrink" />
      ) : null}

      {offline ? (
        <HoverText text={offlineText ?? DEFAULT_OFFLINE_TEXT} side="bottom">
          <span
            role="img"
            aria-label={offlineText ?? DEFAULT_OFFLINE_TEXT}
            tabIndex={0}
            className={cn(
              "inline-flex shrink-0 items-center justify-center rounded-sm text-second focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text",
              hasNotice ? "ml-2" : "ml-4",
            )}
          >
            <CloudOff className="size-4" aria-hidden="true" />
          </span>
        </HoverText>
      ) : null}

      <div data-tauri-drag-region className="h-full min-w-4 flex-1" />

      {drawsButtons ? (
        <div className="flex h-full shrink-0 items-center">
          <button
            type="button"
            aria-label="Minimise"
            onClick={() => void bridge.window.minimize()}
            className="inline-flex h-(--bar-height) w-[46px] items-center justify-center text-second transition-colors duration-(--time-state) hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <line x1="0" y1="5.5" x2="10" y2="5.5" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
          <button
            type="button"
            aria-label={maximized ? "Restore" : "Maximise"}
            onClick={() => void bridge.window.toggleMaximize()}
            className="inline-flex h-(--bar-height) w-[46px] items-center justify-center text-second transition-colors duration-(--time-state) hover:bg-hover hover:text-text focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text"
          >
            {maximized ? (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="0.5" y="2.5" width="7" height="7" stroke="currentColor" strokeWidth="1" />
                <path d="M2.5 2.5V0.5H9.5V7.5H7.5" stroke="currentColor" strokeWidth="1" />
              </svg>
            ) : (
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
                <rect x="0.5" y="0.5" width="9" height="9" stroke="currentColor" strokeWidth="1" />
              </svg>
            )}
          </button>
          <button
            type="button"
            aria-label="Close"
            onClick={onCloseWindow}
            className="inline-flex h-(--bar-height) w-[46px] items-center justify-center text-second transition-colors duration-(--time-state) hover:bg-[#C42B1C] hover:text-white focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-text"
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true">
              <path d="M0.5 0.5L9.5 9.5M9.5 0.5L0.5 9.5" stroke="currentColor" strokeWidth="1" />
            </svg>
          </button>
        </div>
      ) : null}
    </header>
  );
}
