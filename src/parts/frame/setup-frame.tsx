import { useEffect, useState, type ReactNode } from "react";
import { bridge } from "@/bridge";
import { cn } from "@/lib/utils";
import backdropUrl from "./backdrop.png";
import { TitleBar } from "./title-bar";

export interface SetupFrameProps {
  glass?: boolean;
  className?: string;
  children?: ReactNode;
}

/**
 * Full-window chrome for the First Run pages (DESIGN-LANGUAGE.md §5.7).
 * Keeps the frameless title bar so the window can be moved, minimised, maximised
 * and closed, without showing the nav strip or the Play disc.
 */
export function SetupFrame({ glass = true, className, children }: SetupFrameProps) {
  useEffect(() => {
    document.documentElement.dataset.glass = glass ? "on" : "off";
  }, [glass]);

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

  return (
    <div
      className={cn(
        "relative grid h-screen w-screen grid-rows-[var(--bar-height)_minmax(0,1fr)] overflow-hidden bg-window",
        className,
      )}
    >
      {glass ? (
        <img
          src={backdropUrl}
          alt=""
          aria-hidden="true"
          draggable={false}
          className="pointer-events-none absolute inset-0 z-0 h-full w-full object-cover select-none"
        />
      ) : null}

      <TitleBar showWordmark={false} className="relative z-20" />

      <div
        className={cn(
          "relative z-10 min-h-0 min-w-0 px-2 pb-2",
          maximized && "px-4 pb-4",
        )}
      >
        <main className="flex h-full w-full flex-col items-center justify-center overflow-y-auto rounded-2xl bg-card p-6">
          {children}
        </main>
      </div>
    </div>
  );
}
