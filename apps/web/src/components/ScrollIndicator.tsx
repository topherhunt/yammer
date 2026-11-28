import { useEffect, useState } from "react";
import { cx } from "../util/cx";
import { scrollThumb } from "../util/scroll";

// A thin bar at a scroller's right edge that always shows how far down the view sits
// and how much lies above and below. Every scrolling area gets one: phones only flash
// their own bar mid-scroll, and a voice user rarely scrolls by hand. Display-only: the
// area still scrolls natively. Render it inside a `relative` box the same size as the
// scroller; `narrow` halves its width for a dialog.
export function ScrollIndicator({
  scroller,
  narrow = false,
}: {
  scroller: HTMLElement | null;
  narrow?: boolean;
}) {
  const [thumb, setThumb] = useState<ReturnType<typeof scrollThumb>>(null);

  useEffect(() => {
    if (!scroller) return;
    const update = () =>
      // A platform bar that takes up width (classic desktop scroll bars) already always shows.
      setThumb(scroller.offsetWidth > scroller.clientWidth ? null : scrollThumb(scroller));
    // Content growing or shrinking moves the thumb without a scroll event, so watch the
    // scroller's size and each child's, re-observing as children come and go.
    const resizes = new ResizeObserver(update);
    const observeAll = () => {
      resizes.disconnect();
      resizes.observe(scroller);
      for (const child of scroller.children) resizes.observe(child);
    };
    const mutations = new MutationObserver(observeAll);
    observeAll();
    mutations.observe(scroller, { childList: true });
    scroller.addEventListener("scroll", update, { passive: true });
    update();
    return () => {
      scroller.removeEventListener("scroll", update);
      mutations.disconnect();
      resizes.disconnect();
    };
  }, [scroller]);

  if (!thumb) return null;
  const percent = thumb.progress * 100;
  return (
    <div
      aria-hidden="true"
      className={cx(
        "qa-scroll-indicator pointer-events-none absolute bottom-1 right-0.5 top-1 rounded-full bg-gray-400/15 dark:bg-slate-400/10",
        narrow ? "w-0.5" : "w-1",
      )}
    >
      <div
        className="qa-scroll-thumb absolute w-full rounded-full bg-gray-400/70 dark:bg-slate-400/60"
        // A translate percentage is of the thumb's own height, so this lands its top at
        // progress * (track - thumb): flush with the top at 0 and the bottom at 1.
        style={{
          height: `max(1.5rem, ${thumb.size * 100}%)`,
          top: `${percent}%`,
          transform: `translateY(-${percent}%)`,
        }}
      />
    </div>
  );
}
