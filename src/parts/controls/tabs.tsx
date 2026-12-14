import { useRef, type KeyboardEvent } from "react";
import { cn } from "@/lib/utils";

export interface TabOption {
  id: string;
  label: string;
  count?: number;
}

export interface TabsProps {
  label: string;
  tabs: TabOption[];
  value: string;
  onChange: (id: string) => void;
  className?: string;
}

export function Tabs({ label, tabs, value, onChange, className }: TabsProps) {
  const buttonRefs = useRef<Array<HTMLButtonElement | null>>([]);

  function moveFocus(nextIndex: number) {
    const target = tabs[nextIndex];
    if (!target) return;
    onChange(target.id);
    buttonRefs.current[nextIndex]?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number) {
    if (tabs.length === 0) return;
    if (event.key === "ArrowRight") {
      event.preventDefault();
      moveFocus((index + 1) % tabs.length);
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      moveFocus((index - 1 + tabs.length) % tabs.length);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveFocus(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveFocus(tabs.length - 1);
    }
  }

  return (
    <div
      role="tablist"
      aria-label={label}
      className={cn(
        "flex flex-wrap items-end gap-6 border-b border-line",
        className,
      )}
    >
      {tabs.map((tab, index) => {
        const active = tab.id === value;
        return (
          <button
            key={tab.id}
            ref={(node) => {
              buttonRefs.current[index] = node;
            }}
            type="button"
            role="tab"
            aria-selected={active}
            tabIndex={active ? 0 : -1}
            onClick={() => onChange(tab.id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={cn(
              "relative inline-flex cursor-pointer flex-col items-start gap-2 pb-2.5 transition-colors duration-(--time-state) focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-ring",
              active ? "text-text" : "text-second hover:text-text",
            )}
          >
            <span className="inline-flex items-baseline gap-1.5">
              <span className="headline text-label tracking-label leading-none">
                {tab.label}
              </span>
              {tab.count !== undefined && (
                <span className="numeral text-small leading-none text-second">
                  {tab.count}
                </span>
              )}
            </span>
            <span
              aria-hidden="true"
              className={cn(
                "block h-(--line-red) w-(--line-section) origin-left transition-[opacity,transform] duration-(--time-state) ease-(--ease-out)",
                active ? "scale-x-100 bg-red opacity-100" : "scale-x-50 bg-transparent opacity-0",
              )}
            />
          </button>
        );
      })}
    </div>
  );
}
