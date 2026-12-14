import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

const BACKDROP_WIDTH = 160;
const BACKDROP_HEIGHT = 90;
// Overscan when drawing the blurred bitmap so the filter never pulls transparent edges inward.
const OVERSCAN_X = 16;
const OVERSCAN_Y = 9;

export interface BlurredBackdropProps {
  src: string;
  className?: string;
}

/**
 * Bakes a blurred, darkened copy of a mod's main picture onto a tiny canvas once per image
 * change, then lets the GPU stretch that bitmap to the window. This preserves the blurred,
 * dimmed concept backdrop without running a live full-window blur on every resize frame
 * (docs/PLAN-04-BROWSE-AND-MOD-PAGE.md, D9).
 */
export function BlurredBackdrop({ src, className }: BlurredBackdropProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const [loadedSrc, setLoadedSrc] = useState<string | null>(null);
  const ready = loadedSrc === src;

  useEffect(() => {
    let cancelled = false;
    const image = new Image();
    image.decoding = "async";

    image.onload = () => {
      if (cancelled) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;

      ctx.clearRect(0, 0, BACKDROP_WIDTH, BACKDROP_HEIGHT);
      ctx.fillStyle = "#0b0c0e";
      ctx.fillRect(0, 0, BACKDROP_WIDTH, BACKDROP_HEIGHT);

      ctx.save();
      ctx.filter = "blur(8px) brightness(0.28) saturate(0.88)";
      ctx.drawImage(
        image,
        -OVERSCAN_X,
        -OVERSCAN_Y,
        BACKDROP_WIDTH + OVERSCAN_X * 2,
        BACKDROP_HEIGHT + OVERSCAN_Y * 2,
      );
      ctx.restore();

      setLoadedSrc(src);
    };

    image.onerror = () => {
      if (!cancelled) setLoadedSrc(null);
    };

    image.src = src;
    return () => {
      cancelled = true;
    };
  }, [src]);

  return (
    <canvas
      ref={canvasRef}
      width={BACKDROP_WIDTH}
      height={BACKDROP_HEIGHT}
      aria-hidden="true"
      className={cn(
        "pointer-events-none absolute inset-0 z-0 h-full w-full object-cover select-none transition-opacity duration-(--time-move)",
        ready ? "opacity-100" : "opacity-0",
        className,
      )}
    />
  );
}
