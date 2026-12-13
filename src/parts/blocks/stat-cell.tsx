import type { LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";

export interface StatCellProps {
  icon: LucideIcon;
  value: string | number;
  unit: string;
  className?: string;
}

export function StatCell({
  icon: Icon,
  value,
  unit,
  className,
}: StatCellProps) {
  return (
    <div
      className={cn(
        "flex flex-col gap-1 rounded-lg border border-line bg-raised p-4",
        className,
      )}
    >
      <div className="flex items-center gap-2">
        <Icon className="size-4 shrink-0 text-second" aria-hidden="true" />
        <span className="numeral text-section leading-none text-text">
          {value}
        </span>
      </div>
      <span className="text-small leading-normal text-second">{unit}</span>
    </div>
  );
}
