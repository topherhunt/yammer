import { useState, type ReactNode } from "react";
import { useStoreApi } from "../store/context";
import { DialogHost } from "../components/DialogHost";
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
  "Roll up my sleeves",
  "Clear my throat",
];

const STEPS = [
  { icon: "bi-mic-fill", title: "You speak", body: "Say what you want, in your own words." },
  { icon: "bi-stars", title: "Yammer understands", body: "AI reads what you said alongside your document and works out what you mean." },
  { icon: "bi-check2-circle", title: "It happens", body: "The edit lands in your document, highlighted, or the answer appears in the chat." },
];

export function HomeLayout({
  navLeft,
  navRight,
  onBrand,
  children,
}: {
  navLeft?: ReactNode;
  navRight: ReactNode;
  onBrand?: () => void;
  children: ReactNode;
}) {
  const brand = (
    <>
      <i className="qa-rainbow bi bi-megaphone-fill" aria-hidden="true" />
      Yammer
    </>
  );
  return (
    <div className="qa-home-page h-screen overflow-y-auto bg-white text-gray-900 dark:bg-slate-900 dark:text-slate-100">
      <nav className="qa-home-nav sticky top-0 z-10 flex items-center justify-between gap-4 border-b border-gray-200 bg-white/90 px-4 py-3 backdrop-blur dark:border-slate-700 dark:bg-slate-900/90">
        <div className="flex shrink-0 items-center gap-2">
          {navLeft}
          {onBrand ? (
            <button type="button" className="qa-nav-home flex items-center gap-1.5 text-lg font-semibold" onClick={onBrand}>
              {brand}
            </button>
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

export function HomeContent({ cta, footerStart }: { cta: ReactNode; footerStart?: ReactNode }) {
  return (
    <main className="mx-auto flex max-w-5xl flex-col items-center gap-16 px-6 py-12">
      <section className="flex flex-col items-center gap-5 text-center">
        <i className="qa-rainbow bi bi-megaphone-fill text-6xl" aria-hidden="true" />
        <h1 className="text-4xl font-semibold sm:text-5xl">Write with your voice</h1>
        <p className="max-w-xl text-lg text-gray-600 dark:text-slate-300">
          Yammer is a writing workspace you run by talking. Draft, edit, find your documents, and research the web, all without lifting a finger.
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

      <footer className="flex gap-4 text-sm text-gray-500 dark:text-slate-400">
        {footerStart}
        <a href="/privacy-policy" className="hover:underline">
          Privacy
        </a>
        <a href="/terms-of-service" className="hover:underline">
          Terms
        </a>
      </footer>
    </main>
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
        footerStart={
          <button type="button" className="qa-footer-feedback hover:underline" onClick={() => api.getState().dispatch({ type: "draft_feedback" })}>
            Send feedback
          </button>
        }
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
