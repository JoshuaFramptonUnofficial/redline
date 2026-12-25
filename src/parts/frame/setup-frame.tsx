import { useEffect, type ReactNode } from "react";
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
          className="pointer-events-none absolute inset-0 z-0 h-full w-full object-cover select-none [[data-theme='light']_&]:opacity-0"
        />
      ) : null}

      <TitleBar showWordmark={false} className="relative z-20" />

      {/* Same shape as the main frame's page panel: straight under the title bar, flush to the
          window's edges, bending only at the bottom-right corner. */}
      <div className="relative z-10 min-h-0 min-w-0">
        {/* Each page centres itself with my-auto; justify-center here would push the top of a page
            taller than the window out of reach. */}
        <main className="flex h-full w-full flex-col items-center overflow-y-auto rounded-br-2xl bg-card p-6">
          {children}
        </main>
      </div>
    </div>
  );
}
