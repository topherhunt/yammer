import { useState, type ReactNode } from "react";
import { useStoreApi } from "../store/context";
import { DialogHost } from "../components/DialogHost";
import { Brand } from "../components/Brand";
import { AccountName, MenuToggle } from "../components/NavItems";
import { Notice } from "../components/Notice";
import { COMMANDS_INTRO, CommandCards, WakeWordCallout } from "../components/ThingsToSay";

// The home page: where every page load starts, and where "go back to the home
// page" returns with the mic released. Signed out, AuthGate shows it with log-in
// links in the nav and Google sign-in as its call to action.

export const ENTER_LABELS = [
  "Start editing",
  "Let's get to work",
  "Enter the workspace",
  "Enter the matrix",
  "Let's get started",
  "Start yammering",
  "Let's write something",
  "Warm up the mic",
  "Let's dive in",
  "Get it rolling",
];

const STEPS = [
  { icon: "bi-mic-fill", title: "You speak", body: "Say what you want, in your own words." },
  { icon: "bi-stars", title: "Yammer understands", body: "AI reads what you said alongside your document and works out what you mean." },
  { icon: "bi-check2-circle", title: "It happens", body: "The edit lands in your document, highlighted, or the answer appears in the chat." },
];

/** The brand returns home: `onBrand` for an in-app view switch, `brandHref` for a
 * plain link from a page outside the app; with neither it is static text. */
export function HomeLayout({
  navLeft,
  navRight,
  onBrand,
  brandHref,
  children,
}: {
  navLeft?: ReactNode;
  navRight?: ReactNode;
  onBrand?: () => void;
  brandHref?: string;
  children: ReactNode;
}) {
  const brand = <Brand />;
  return (
    <div className="qa-home-page h-screen overflow-y-auto bg-white text-gray-900 dark:bg-slate-900 dark:text-slate-100">
      <nav className="qa-home-nav sticky top-0 z-10 flex items-center justify-between gap-4 border-b border-gray-200 bg-white/90 px-4 py-3 backdrop-blur dark:border-slate-700 dark:bg-slate-900/90">
        <div className="flex shrink-0 items-center gap-2">
          {navLeft}
          {onBrand ? (
            <button type="button" className="qa-nav-home flex items-center gap-1.5 text-lg font-semibold" onClick={onBrand}>
              {brand}
            </button>
          ) : brandHref ? (
            <a href={brandHref} className="qa-nav-home flex items-center gap-1.5 text-lg font-semibold">
              {brand}
            </a>
          ) : (
            <span className="qa-nav-home flex items-center gap-1.5 text-lg font-semibold">{brand}</span>
          )}
        </div>
        {navRight}
      </nav>
      {children}
    </div>
  );
}

export function HomeContent({ cta }: { cta: ReactNode }) {
  return (
    <main className="mx-auto flex max-w-5xl flex-col items-center gap-16 px-6 py-12">
      <section className="flex flex-col items-center gap-5 text-center">
        <img src="/favicon.svg" alt="" className="qa-hero-icon h-16 w-16" />
        {/* The rainbow megaphone, kept for reuse: <i className="qa-rainbow bi bi-megaphone-fill text-6xl" aria-hidden="true" /> */}
        <h1 className="text-4xl font-semibold sm:text-5xl">Write with your voice</h1>
        <p className="max-w-xl text-lg text-gray-600 dark:text-slate-300">
          Yammer is an AI-powered hands-free writing workspace you run by talking. Draft, edit, find your documents, and research the web.
        </p>
        <div className="mt-2 flex flex-col items-center gap-3">{cta}</div>
        <WakeWordCallout />
      </section>

      <section className="w-full">
        <h2 className="mb-6 text-center text-2xl font-semibold">How it works</h2>
        <ol className="grid gap-4 sm:grid-cols-3">
          {STEPS.map((step, i) => (
            <li key={step.title} className="flex flex-col items-center gap-2 rounded-xl border border-gray-200 p-5 text-center dark:border-slate-700">
              <i className={`bi ${step.icon} text-3xl text-gray-400 dark:text-slate-500`} aria-hidden="true" />
              <h3 className="font-semibold">
                {i + 1}. {step.title}
              </h3>
              <p className="text-sm text-gray-600 dark:text-slate-300">{step.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="w-full">
        <h2 className="mb-2 text-center text-2xl font-semibold">Things you can say</h2>
        <p className="mb-6 text-center text-gray-600 dark:text-slate-300">{COMMANDS_INTRO}</p>
        <CommandCards />
      </section>

      <SiteFooter />
    </main>
  );
}

/** `home` adds a Home link, for pages other than the home page. */
export function SiteFooter({ home }: { home?: boolean }) {
  return (
    <footer className="qa-site-footer flex gap-4 text-sm text-gray-500 dark:text-slate-400">
      {home && (
        <a href="/" className="qa-footer-home hover:underline">
          Home
        </a>
      )}
      <a href="/about" className="qa-footer-about hover:underline">
        About
      </a>
      <a href="/privacy-policy" className="qa-footer-privacy hover:underline">
        Privacy
      </a>
      <a href="/terms-of-service" className="qa-footer-terms hover:underline">
        Terms
      </a>
    </footer>
  );
}

/** The signed-in home page, with the workspace's menu (its workspace items dimmed). */
export function HomePage() {
  const api = useStoreApi();
  // Picked once per visit, so it doesn't change under the user mid-read.
  const [label] = useState(() => ENTER_LABELS[Math.floor(Math.random() * ENTER_LABELS.length)]!);

  return (
    <HomeLayout navLeft={<MenuToggle />} navRight={<AccountName />}>
      <DialogHost />
      <Notice />
      <HomeContent
        cta={
          <>
            <button
              type="button"
              className="qa-enter-workspace btn bg-blue-500 px-8 py-4 text-xl font-medium text-white shadow-lg dark:bg-blue-600"
              onClick={() => api.getState().enterWorkspace()}
            >
              {label}
            </button>
            <p className="max-w-sm text-sm text-gray-500 dark:text-slate-400">
              This turns on the microphone. Say "go back to the home page" any time to turn it off and come back here.
            </p>
          </>
        }
      />
    </HomeLayout>
  );
}
