// What you can say to Yammer, shown on the home page and in the Help dialog.
// Every example is a phrase the live eval checks (apps/server/src/eval/cases.ts):
// keep the two in step when changing either.

interface CommandGroup {
  icon: string;
  /** Whole literal class strings, so Tailwind's scanner finds them. `fg` also colors the bullets. */
  bg: string;
  fg: string;
  title: string;
  examples: string[];
  note?: string;
}

export const COMMAND_GROUPS: CommandGroup[] = [
  {
    icon: "bi-pencil-fill",
    bg: "bg-rose-100 dark:bg-rose-400/15",
    fg: "text-rose-500 dark:text-rose-300",
    title: "Write",
    examples: ["New line: thanks for all your hard work this quarter.", "Add a sentence at the end about our trip to Maine."],
    note: "Say \"comma\" or \"period\" to put punctuation exactly where you want it.",
  },
  {
    icon: "bi-magic",
    bg: "bg-sky-100 dark:bg-sky-400/15",
    fg: "text-sky-500 dark:text-sky-300",
    title: "Edit by describing",
    examples: [
      "Change Monday to Friday.",
      "Reword that sentence to sound more professional.",
      "Make the second paragraph warmer.",
      "Put the cursor at the end of the first paragraph.",
    ],
    note: "New edits glow yellow, then fade.",
  },
  {
    icon: "bi-clock-history",
    bg: "bg-amber-100 dark:bg-amber-400/15",
    fg: "text-amber-500 dark:text-amber-300",
    title: "Undo and history",
    examples: [
      "Undo that.",
      "Undo the last three edits.",
      "Redo that.",
      "Show me the edit history.",
      "Put the methods paragraph back the way it was in the earlier version.",
    ],
  },
  {
    icon: "bi-folder2-open",
    bg: "bg-teal-100 dark:bg-teal-400/15",
    fg: "text-teal-500 dark:text-teal-300",
    title: "Your documents",
    examples: [
      "Start a new document called Grocery List.",
      "Rename this document to Quarterly Update.",
      "Open my woodchuck poem.",
      "Open the one I worked on yesterday.",
      "Show me my other documents.",
    ],
    note: "Ask for several steps at once: \"Open the woodchuck document and add a line at the end about acorns.\"",
  },
  {
    icon: "bi-search-heart",
    bg: "bg-emerald-100 dark:bg-emerald-400/15",
    fg: "text-emerald-500 dark:text-emerald-300",
    title: "Research",
    examples: [
      "Search the web for the latest research on eye-tracking devices for ALS.",
      "Read wikipedia.org/wiki/Woodchuck and add a summary to the end of my notes.",
      "What did we find out last week about feeding tubes?",
    ],
    note: "Yammer only goes online when you ask, and remembers every page it reads.",
  },
  {
    icon: "bi-arrows-move",
    bg: "bg-violet-100 dark:bg-violet-400/15",
    fg: "text-violet-500 dark:text-violet-300",
    title: "Getting around",
    examples: [
      "Show me the chat.",
      "Take me back to the document.",
      "Scroll down half a screen.",
      "Take me to the top of the document.",
      "Open settings.",
      "Close that.",
    ],
  },
  {
    icon: "bi-box-arrow-up",
    bg: "bg-lime-100 dark:bg-lime-400/15",
    fg: "text-lime-600 dark:text-lime-300",
    title: "Settings and sharing",
    examples: ["Switch to dark mode.", "Turn off sound effects.", "Copy the whole document.", "Download this as a Word document."],
  },
  {
    icon: "bi-mic-fill",
    bg: "bg-indigo-100 dark:bg-indigo-400/15",
    fg: "text-indigo-500 dark:text-indigo-300",
    title: "The microphone",
    examples: ["Stop listening.", "Hold on, I'm talking to my wife.", "Go back to the home page.", "Refresh the page."],
    note: "Pausing takes a clear request like \"stop listening\"; a bare \"stop\" only halts what Yammer is doing. Going home turns the mic fully off so your phone's assistant can hear you; refreshing reloads Yammer from scratch.",
  },
  {
    icon: "bi-chat-heart-fill",
    bg: "bg-fuchsia-100 dark:bg-fuchsia-400/15",
    fg: "text-fuchsia-500 dark:text-fuchsia-300",
    title: "Feedback",
    examples: ["Tell the developer the mic keeps cutting me off.", "Include my session log.", "Send it."],
    note: "Yammer writes it up in a form and waits for you to say \"send it\". Prefer typing? Use Send feedback at the bottom of the home page.",
  },
];

export const COMMANDS_INTRO = "These are examples, not magic words. Say it however you'd say it to a person.";

export function WakeWordCallout() {
  return (
    <p className="qa-wake-word flex items-center gap-2 rounded-lg bg-indigo-50 px-4 py-3 text-sm text-indigo-900 dark:bg-indigo-400/10 dark:text-indigo-200">
      <i className="bi bi-moon-stars-fill text-lg" aria-hidden="true" />
      <span>
        Paused? Say <strong>"Yammer, wake up."</strong> While paused, Yammer listens on your device for those words only, and sends nothing anywhere.
      </span>
    </p>
  );
}

/** The home page's grid of cards. */
export function CommandCards() {
  return (
    <ul className="qa-commands grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
      {COMMAND_GROUPS.map((g) => (
        <li key={g.title} className="qa-command-group flex flex-col gap-3 rounded-xl border border-gray-200 p-5 dark:border-slate-700">
          <div className="flex items-center gap-3">
            <span className={`grid h-9 w-9 shrink-0 place-items-center rounded-full text-lg ${g.bg} ${g.fg}`}>
              <i className={`bi ${g.icon}`} aria-hidden="true" />
            </span>
            <h3 className="font-semibold">{g.title}</h3>
          </div>
          <ExampleList group={g} />
        </li>
      ))}
    </ul>
  );
}

/** The Help dialog's compact version. */
export function CommandList() {
  return (
    <div className="qa-commands flex flex-col gap-4">
      {COMMAND_GROUPS.map((g) => (
        <section key={g.title} className="qa-command-group flex flex-col gap-1">
          <h3 className="flex items-center gap-2 font-semibold text-gray-800 dark:text-slate-100">
            <i className={`bi ${g.icon}`} aria-hidden="true" />
            {g.title}
          </h3>
          <ExampleList group={g} />
        </section>
      ))}
    </div>
  );
}

function ExampleList({ group }: { group: CommandGroup }) {
  return (
    <>
      <ul className="flex flex-col gap-1 text-sm text-gray-700 dark:text-slate-200">
        {group.examples.map((e) => (
          <li key={e} className="qa-command-example flex gap-2">
            <i className={`bi bi-diamond-fill shrink-0 text-[0.45rem] ${group.fg}`} aria-hidden="true" />
            <span>"{e}"</span>
          </li>
        ))}
      </ul>
      {group.note && <p className="text-sm text-gray-500 dark:text-slate-400">{group.note}</p>}
    </>
  );
}
