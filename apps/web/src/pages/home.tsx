import { useState, type ReactNode } from "react";
import { useStoreApi } from "../store/context";
import { DialogHost } from "../components/DialogHost";
import { AccountName, MenuToggle } from "../components/NavItems";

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

// Tone classes are whole literal strings so Tailwind's scanner finds them.
const FEATURES = [
  {
    icon: "bi-universal-access",
    tone: "bg-rose-100 text-rose-500 dark:bg-rose-400/15 dark:text-rose-300",
    title: "Hands-free, start to finish",
    body: "Create, open, edit, and save documents by voice alone. Mouse and keyboard work too, but you never need them.",
  },
  {
    icon: "bi-chat-heart-fill",
    tone: "bg-violet-100 text-violet-500 dark:bg-violet-400/15 dark:text-violet-300",
    title: "Talk, don't just dictate",
    body: "Say it the way you'd say it to a person. Dictating text is just one of the things you can ask for.",
  },
  {
    icon: "bi-magic",
    tone: "bg-sky-100 text-sky-500 dark:bg-sky-400/15 dark:text-sky-300",
    title: "Edit by describing",
    body: "\"Make the second paragraph warmer\" or \"fix that last sentence\". New edits glow yellow, then fade.",
  },
  {
    icon: "bi-clock-history",
    tone: "bg-amber-100 text-amber-500 dark:bg-amber-400/15 dark:text-amber-300",
    title: "Every edit is kept",
    body: "Each change is saved in the document's history. Say \"undo that\", or ask for an earlier version back.",
  },
  {
    icon: "bi-search-heart",
    tone: "bg-emerald-100 text-emerald-500 dark:bg-emerald-400/15 dark:text-emerald-300",
    title: "Research out loud",
    body: "Ask a question and Yammer searches the web, reads pages, and remembers its sources for later.",
  },
  {
    icon: "bi-folder2-open",
    tone: "bg-teal-100 text-teal-500 dark:bg-teal-400/15 dark:text-teal-300",
    title: "Find any document",
    body: "\"Open my letter to Sam\" or \"the one I wrote last Tuesday\": ask by name or by date.",
  },
  {
    icon: "bi-pause-circle-fill",
    tone: "bg-indigo-100 text-indigo-500 dark:bg-indigo-400/15 dark:text-indigo-300",
    title: "Pause, wake, or step away",
    body: "\"Stop listening\" pauses until you say \"Yammer, wake up\". \"Go back to the home page\" turns the mic fully off.",
  },
  {
    icon: "bi-box-arrow-up",
    tone: "bg-lime-100 text-lime-600 dark:bg-lime-400/15 dark:text-lime-300",
    title: "Take it with you",
    body: "Copy a document, or download it as Markdown or a Word file.",
  },
  {
    icon: "bi-piggy-bank-fill",
    tone: "bg-pink-100 text-pink-500 dark:bg-pink-400/15 dark:text-pink-300",
    title: "Spending in plain sight",
    body: "A meter shows what each document has cost, and a daily cap means no surprises.",
  },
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

export function HomeContent({ cta }: { cta: ReactNode }) {
  return (
    <main className="mx-auto flex max-w-5xl flex-col items-center gap-16 px-6 py-12">
      <section className="flex flex-col items-center gap-5 text-center">
        <i className="qa-rainbow bi bi-megaphone-fill text-6xl" aria-hidden="true" />
        <h1 className="text-4xl font-semibold sm:text-5xl">Write with your voice</h1>
        <p className="max-w-xl text-lg text-gray-600 dark:text-slate-300">
          Yammer is a writing workspace you run by talking. Draft, edit, find your documents, and research the web, all without lifting a finger.
        </p>
        <div className="mt-2 flex flex-col items-center gap-3">{cta}</div>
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
        <h2 className="mb-6 text-center text-2xl font-semibold">What you can do</h2>
        <ul className="qa-home-features grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map((f) => (
            <li key={f.title} className="flex gap-4 rounded-xl border border-gray-200 p-5 dark:border-slate-700">
              <span className={`grid h-11 w-11 shrink-0 place-items-center rounded-full text-xl ${f.tone}`}>
                <i className={`bi ${f.icon}`} aria-hidden="true" />
              </span>
              <div className="flex flex-col gap-1">
                <h3 className="font-semibold">{f.title}</h3>
                <p className="text-sm text-gray-600 dark:text-slate-300">{f.body}</p>
              </div>
            </li>
          ))}
        </ul>
      </section>

      <footer className="flex gap-4 text-sm text-gray-500 dark:text-slate-400">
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
