import { Settings, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge, HoverText } from "@/parts/controls";

export interface PageEntry {
  id: string;
  name: string;
  icon: LucideIcon;
  count?: number;
  disabled?: boolean;
  tooltip?: string;
}

export interface NavStripProps {
  pages: PageEntry[];
  active: string;
  onNavigate(id: string): void;
  onSettings?(): void;
  className?: string;
}

export function NavStrip({ pages, active, onNavigate, onSettings, className }: NavStripProps) {
  return (
    <nav
      aria-label="Navigation"
      className={cn(
        "flex h-full w-(--strip-width) flex-col items-center bg-glass-strip py-4 glass",
        className,
      )}
    >
      <div className="flex flex-col items-center gap-2">
        {pages.map((page) => {
          const Icon = page.icon;
          const isDisabled = Boolean(page.disabled);
          const isActive = !isDisabled && page.id === active;
          const count = page.count ?? 0;
          const tooltipText = page.tooltip ?? page.name;
          const ariaLabel = isDisabled
            ? tooltipText
            : count > 0
              ? `${page.name} (${count})`
              : page.name;

          return (
            <HoverText key={page.id} text={tooltipText} side="right">
              <button
                type="button"
                disabled={isDisabled}
                aria-label={ariaLabel}
                aria-current={isActive ? "page" : undefined}
                onClick={isDisabled ? undefined : () => onNavigate(page.id)}
                className={cn(
                  "relative inline-flex size-10 items-center justify-center rounded-lg transition-[color,background-color,transform] duration-(--time-state) ease-(--ease-out) focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text",
                  isDisabled
                    ? "cursor-default text-second opacity-40"
                    : isActive
                      ? "cursor-pointer bg-raised text-text active:scale-95"
                      : "cursor-pointer text-second hover:bg-hover hover:text-text active:scale-95",
                )}
              >
                <Icon className="size-5" aria-hidden="true" />
                {!isDisabled && count > 0 ? (
                  <span className="pointer-events-none absolute top-0 right-0">
                    <Badge count={count} />
                  </span>
                ) : null}
              </button>
            </HoverText>
          );
        })}
      </div>

      {onSettings ? (
        <div className="mt-auto">
          <HoverText text="Settings" side="right">
            <button
              type="button"
              aria-label="Settings"
              onClick={onSettings}
              className="inline-flex size-10 cursor-pointer items-center justify-center rounded-lg text-second transition-[color,background-color,transform] duration-(--time-state) ease-(--ease-out) hover:bg-hover hover:text-text active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text"
            >
              <Settings className="size-5" aria-hidden="true" />
            </button>
          </HoverText>
        </div>
      ) : null}
    </nav>
  );
}
