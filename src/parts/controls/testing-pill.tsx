import { LABEL_PILL_HOVER, LabelPill } from "./label-pill";

export const TESTING_PILL_HOVER = LABEL_PILL_HOVER.testing;

export interface TestingPillProps {
  /** Compact high-contrast pill for mod tiles over artwork; default for headers and list rows. */
  compact?: boolean;
  className?: string;
}

export function TestingPill({ compact = false, className }: TestingPillProps) {
  return <LabelPill label="testing" compact={compact} className={className} />;
}
