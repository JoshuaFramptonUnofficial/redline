import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

export interface TileGridProps {
  children: ReactNode;
  min?: number;
  className?: string;
}

// 260 gives four tiles across at 1280 wide (5.2), and three at the smallest window or beside the filter column.
export function TileGrid({ children, min = 260, className }: TileGridProps) {
  return (
    <div
      style={{
        gridTemplateColumns: `repeat(auto-fill, minmax(min(100%, ${min}px), 1fr))`,
      }}
      className={cn("grid gap-4", className)}
    >
      {children}
    </div>
  );
}
