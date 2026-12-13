import type { ReactNode } from "react";
import { ChevronLeft } from "lucide-react";
import { cn } from "@/lib/utils";
import { IconButton } from "@/parts/controls";
import { SectionTitle } from "./section-title";

export interface PageHeaderProps {
  title: string;
  size?: "section" | "page";
  onBack?: () => void;
  actions?: ReactNode;
  className?: string;
}

export function PageHeader({
  title,
  size = "section",
  onBack,
  actions,
  className,
}: PageHeaderProps) {
  return (
    <header
      className={cn(
        "flex items-end justify-between gap-4 pt-2",
        className,
      )}
    >
      <div className="flex min-w-0 items-end gap-2">
        {onBack && (
          <IconButton icon={ChevronLeft} label="Back" onClick={onBack} />
        )}
        {size === "page" ? (
          <div className="flex min-w-0 flex-col items-start gap-2">
            <h1 className="headline text-page-title leading-none text-text">
              {title}
            </h1>
            <span
              aria-hidden="true"
              className="block h-(--line-red) w-(--line-section) bg-red"
            />
          </div>
        ) : (
          <SectionTitle>{title}</SectionTitle>
        )}
      </div>
      {actions && (
        <div className="flex shrink-0 items-end gap-2">{actions}</div>
      )}
    </header>
  );
}
