export interface BadgeProps {
  count: number;
  max?: number;
}

export function badgeText(count: number, max = 99): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  const whole = Math.floor(count);
  if (whole <= 0) return null;
  if (Number.isFinite(max) && whole > max) return `${Math.floor(max)}+`;
  return String(whole);
}

export function Badge({ count, max = 99 }: BadgeProps) {
  const text = badgeText(count, max);
  if (text === null) return null;

  return (
    <span className="inline-flex h-4 min-w-4 items-center justify-center rounded-full bg-text px-1 font-medium leading-none text-window numeral text-small">
      {text}
    </span>
  );
}
