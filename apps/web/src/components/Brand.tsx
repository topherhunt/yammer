import type { CSSProperties } from "react";

// The nav-bar brand: the favicon, then "Yammer" with each letter fading from the
// text color into a slow pastel rainbow, one letter after another (.qa-rainbow-letter).
// The icon scales with the surrounding font size.

export function Brand() {
  return (
    <>
      <img src="/favicon.svg" alt="" className="qa-brand-icon h-[1.25em] w-[1.25em]" />
      {/* The rainbow megaphone, kept for reuse: <i className="qa-rainbow bi bi-megaphone-fill" aria-hidden="true" /> */}
      <span className="qa-brand-name">
        {[..."Yammer"].map((letter, i) => (
          <span key={i} className="qa-rainbow-letter" style={{ "--i": i } as CSSProperties}>
            {letter}
          </span>
        ))}
      </span>
    </>
  );
}
