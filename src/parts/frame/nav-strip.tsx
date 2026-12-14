import { Settings, type LucideIcon } from "lucide-react";
import { cn } from "@/lib/utils";
import { Badge, HoverText } from "@/parts/controls";

export interface PageEntry {
  id: string;
  name: string;
  icon: LucideIcon;
  count?: number;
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
          const isActive = page.id === active;
          const count = page.count ?? 0;

          return (
            <HoverText key={page.id} text={page.name} side="right">
              <button
                type="button"
                aria-label={count > 0 ? `${page.name} (${count})` : page.name}
                aria-current={isActive ? "page" : undefined}
                onClick={() => onNavigate(page.id)}
                className={cn(
                  "relative inline-flex size-10 cursor-pointer items-center justify-center rounded-lg transition-[color,background-color,transform] duration-(--time-state) ease-(--ease-out) active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-text",
                  isActive ? "bg-raised text-text" : "text-second hover:bg-hover hover:text-text",
                )}
              >
                <Icon className="size-5" aria-hidden="true" />
                {count > 0 ? (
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
