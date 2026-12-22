import { FlaskConical, Sparkles, Star, type LucideIcon } from "lucide-react";
import { normalizeListingLabels } from "@/catalogue/labels";
import type { ListingLabel } from "@/catalogue/types";
import { cn } from "@/lib/utils";
import { HoverText } from "./hover-text";

export const LABEL_PILL_HOVER: Readonly<Record<ListingLabel, string>> = {
  featured: "Featured by the Redline team",
  testing: "The creator marked this mod as in testing",
  updated: "Recently updated",
};

interface LabelStyle {
  text: string;
  hover: string;
  icon: LucideIcon;
  iconClass?: string;
  compactClass: string;
  defaultClass: string;
}

const LABEL_STYLES: Readonly<Record<ListingLabel, LabelStyle>> = {
  featured: {
    text: "Featured",
    hover: LABEL_PILL_HOVER.featured,
    icon: Star,
    iconClass: "fill-current",
    compactClass:
      "gap-1 border-featured-pill-border bg-featured-pill-bg px-1.5 py-0.5 text-[11px] text-featured-pill-text",
    defaultClass:
      "gap-1.5 border-featured-border bg-featured-bg px-2.5 py-1 text-small text-featured-text",
  },
  testing: {
    text: "Testing",
    hover: LABEL_PILL_HOVER.testing,
    icon: FlaskConical,
    compactClass:
      "gap-1 border-testing-pill-border bg-testing-pill-bg px-1.5 py-0.5 text-[11px] text-testing-pill-text",
    defaultClass:
      "gap-1.5 border-testing-border bg-testing-bg px-2.5 py-1 text-small text-testing-text",
  },
  updated: {
    text: "Updated",
    hover: LABEL_PILL_HOVER.updated,
    icon: Sparkles,
    compactClass:
      "gap-1 border-updated-pill-border bg-updated-pill-bg px-1.5 py-0.5 text-[11px] text-updated-pill-text",
    defaultClass:
      "gap-1.5 border-updated-border bg-updated-bg px-2.5 py-1 text-small text-updated-text",
  },
};

export interface LabelPillProps {
  label: ListingLabel;
  /** Compact high-contrast pill for mod tiles over artwork; default for headers and list rows. */
  compact?: boolean;
  className?: string;
}

export function LabelPill({ label, compact = false, className }: LabelPillProps) {
  const style = LABEL_STYLES[label];
  const Icon = style.icon;

  return (
    <HoverText text={style.hover}>
      <span
        data-listing-label={label}
        aria-label={`${style.text}: ${style.hover}`}
        className={cn(
          "inline-flex shrink-0 items-center rounded-full border font-medium leading-none select-none",
          compact ? style.compactClass : style.defaultClass,
          className,
        )}
      >
        <Icon
          className={cn(compact ? "size-3 shrink-0" : "size-3.5 shrink-0", style.iconClass)}
          aria-hidden="true"
        />
        <span>{style.text}</span>
      </span>
    </HoverText>
  );
}

export interface ListingLabelPillsProps {
  labels?: readonly string[];
  /** Compact high-contrast pills for mod tiles over artwork; default for headers and list rows. */
  compact?: boolean;
  className?: string;
}

export function ListingLabelPills({
  labels,
  compact = false,
  className,
}: ListingLabelPillsProps) {
  const active = normalizeListingLabels(labels);
  if (active.length === 0) return null;

  return (
    <div
      className={cn(
        "inline-flex flex-wrap items-center",
        compact ? "gap-1" : "gap-1.5",
        className,
      )}
    >
      {active.map((label) => (
        <LabelPill key={label} label={label} compact={compact} />
      ))}
    </div>
  );
}
