import type { ScrollCommand } from "../store/store";

export interface ScrollBox {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** The scrollTop a voice scroll command moves a panel to: `count` lines or pages (90%
 * of a screen each), or all the way, clamped to the scrollable range. */
export function scrollCommandTop(
  box: ScrollBox,
  cmd: Pick<ScrollCommand, "direction" | "amount" | "count">,
  lineHeight: number,
): number {
  const max = Math.max(box.scrollHeight - box.clientHeight, 0);
  if (cmd.amount === "end") return cmd.direction === "down" ? max : 0;
  const step = (cmd.amount === "page" ? box.clientHeight * 0.9 : lineHeight) * cmd.count;
  const top = box.scrollTop + (cmd.direction === "down" ? step : -step);
  return Math.min(Math.max(top, 0), max);
}

/** A scroll bar thumb as fractions of its track: `size` is the share of the content
 * on screen, `progress` how far down the view sits (0 top, 1 bottom). Null when the
 * content fits, or the panel is hidden and has no height. */
export function scrollThumb(box: ScrollBox): { size: number; progress: number } | null {
  const max = box.scrollHeight - box.clientHeight;
  if (box.clientHeight === 0 || max < 1) return null;
  return {
    size: box.clientHeight / box.scrollHeight,
    // iOS overscroll briefly reports a scrollTop past either end.
    progress: Math.min(Math.max(box.scrollTop / max, 0), 1),
  };
}
