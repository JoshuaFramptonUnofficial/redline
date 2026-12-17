// The rules of the picture gallery's thumbnail column, kept apart from the picture so they can be
// tested without a screen.

/**
 * Where the column must scroll to so the thumbnail is fully in view, or the current position when
 * it already is. All numbers are screen coordinates of the same kind (the column's and the
 * thumbnail's top and bottom edges), `scrollTop` is the column's own. `margin` keeps a little of
 * the picture's border and focus ring in view.
 */
export function scrollTopToReveal(
  column: { top: number; bottom: number; scrollTop: number },
  item: { top: number; bottom: number },
  margin = 4,
): number {
  if (item.top - margin < column.top)
    return Math.max(0, column.scrollTop - (column.top - item.top + margin));
  if (item.bottom + margin > column.bottom) {
    return column.scrollTop + (item.bottom + margin - column.bottom);
  }
  return column.scrollTop;
}

/** The tile an arrow key moves to (Up and Left go back, Down and Right go on), or null for any other key. */
export function neighbourTile(
  key: string,
  index: number,
  tileCount: number,
): number | null {
  if (tileCount <= 0) return null;
  if (key === "ArrowDown" || key === "ArrowRight")
    return Math.min(index + 1, tileCount - 1);
  if (key === "ArrowUp" || key === "ArrowLeft") return Math.max(index - 1, 0);
  if (key === "Home") return 0;
  if (key === "End") return tileCount - 1;
  return null;
}
