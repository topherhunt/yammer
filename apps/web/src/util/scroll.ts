import type { ScrollCommand } from "../store/store";

export interface ScrollBox {
  scrollTop: number;
  clientHeight: number;
  scrollHeight: number;
}

/** The scrollTop a voice scroll command moves a panel to: a line, 90% of a screen,
 * or all the way, clamped to the scrollable range. */
export function scrollCommandTop(box: ScrollBox, cmd: Pick<ScrollCommand, "direction" | "amount">, lineHeight: number): number {
  const max = Math.max(box.scrollHeight - box.clientHeight, 0);
  if (cmd.amount === "end") return cmd.direction === "down" ? max : 0;
  const step = cmd.amount === "page" ? box.clientHeight * 0.9 : lineHeight;
  const top = box.scrollTop + (cmd.direction === "down" ? step : -step);
  return Math.min(Math.max(top, 0), max);
}
