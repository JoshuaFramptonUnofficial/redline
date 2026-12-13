import { useEffect, useRef, useState } from "react";
import type { StatusLevel } from "@/catalogue/types";
import { cn } from "@/lib/utils";
import "./notice-pill.css";

export interface NoticePillProps {
  level: StatusLevel;
  message: string;
  className?: string;
}

const LEVEL_BORDER: Record<StatusLevel, string> = {
  info: "border-line",
  warning: "border-amber",
  critical: "border-red",
};

// Gap between the end of a scrolling notice and its repeat; matches `pr-8` below.
const MARQUEE_GAP_PX = 32;
// Calm reading speed so short and long notices move at the same pace.
const MARQUEE_SPEED_PX_PER_SEC = 36;
const MIN_DURATION_SEC = 4;

interface ScrollMetrics {
  overflows: boolean;
  distance: number;
}

export function NoticePill({ level, message, className }: NoticePillProps) {
  const viewportRef = useRef<HTMLDivElement>(null);
  const measureRef = useRef<HTMLSpanElement>(null);
  const [scroll, setScroll] = useState<ScrollMetrics>({ overflows: false, distance: 0 });

  useEffect(() => {
    const viewport = viewportRef.current;
    const measure = measureRef.current;
    if (!viewport || !measure) return;

    const update = () => {
      const viewportWidth = viewport.clientWidth;
      const textWidth = measure.getBoundingClientRect().width;
      // 1px tolerance avoids subpixel rounding starting a scroll on text that fits.
      const overflows = textWidth > viewportWidth + 1;
      const distance = overflows ? Math.ceil(textWidth + MARQUEE_GAP_PX) : 0;
      setScroll((previous) =>
        previous.overflows === overflows && previous.distance === distance
          ? previous
          : { overflows, distance },
      );
    };

    update();

    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(viewport);
    observer.observe(measure);
    return () => observer.disconnect();
  }, [message]);

  const durationSeconds = Math.max(MIN_DURATION_SEC, scroll.distance / MARQUEE_SPEED_PX_PER_SEC);

  return (
    <div
      role="status"
      className={cn(
        "notice-pill inline-flex h-[22px] max-w-[320px] min-w-0 items-center rounded-full border bg-glass-pill px-3 text-small leading-snug text-text glass",
        LEVEL_BORDER[level],
        className,
      )}
    >
      <div ref={viewportRef} className="min-w-0 flex-auto overflow-hidden whitespace-nowrap">
        <span
          key={message}
          className={cn("inline-flex w-max items-center", scroll.overflows && "notice-pill-track")}
          style={
            scroll.overflows ? { animationDuration: `${durationSeconds.toFixed(2)}s` } : undefined
          }
        >
          <span className={cn("inline-block", scroll.overflows && "pr-8")}>
            <span ref={measureRef} className="inline-block">
              {message}
            </span>
          </span>
          {scroll.overflows ? (
            <span aria-hidden="true" className="inline-block pr-8">
              {message}
            </span>
          ) : null}
        </span>
      </div>
    </div>
  );
}
