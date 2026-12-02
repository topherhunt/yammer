import { useEffect, useReducer, useRef, useState } from "react";
import type { ReactNode, RefObject } from "react";
import type { Action, SortKey, Theme } from "@yammer/shared";
import { formatAge } from "@yammer/core";
import { userClock } from "../util/clock";
import { cx } from "../util/cx";
import { scrollCommandTop } from "../util/scroll";
import { useAppStore, useStoreApi } from "../store/context";
import { useAccount } from "../account";
import { ScrollIndicator } from "./ScrollIndicator";
import { COMMANDS_INTRO, CommandList, WakeWordCallout } from "./ThingsToSay";

// Modal host for the dialogs (menu / help / settings / load / history / feedback). Fully
// mouse+keyboard operable: Escape and backdrop-click close, every option is a
// native button. Each option maps to exactly one Action dispatched through the
// reducer -- the same actions the LLM would emit by voice.

// `icon` is a Bootstrap Icons class (https://icons.getbootstrap.com). Items that
// `need` the workspace are disabled on the home page; those that need a document,
// also while no document is open. The menu is two columns, so items come in related
// pairs, with labels short enough for half a 320px-wide phone; a `wide` item spans both.
const MENU_ITEMS: { label: string; icon: string; action: Action; qa: string; needs?: "workspace" | "document"; wide?: true }[] = [
  { label: "New document", icon: "bi-file-earmark-plus", action: { type: "new_document" }, qa: "qa-menu-new", needs: "workspace" },
  { label: "Load document", icon: "bi-folder2-open", action: { type: "open_dialog", dialog: "load" }, qa: "qa-menu-load", needs: "workspace" },
  { label: "Edit history", icon: "bi-clock-history", action: { type: "open_dialog", dialog: "history" }, qa: "qa-menu-history", needs: "document" },
  { label: "Copy document", icon: "bi-clipboard", action: { type: "copy_document" }, qa: "qa-menu-copy", needs: "document" },
  { label: "Download .md", icon: "bi-markdown", action: { type: "download_document", format: "md" }, qa: "qa-menu-download-md", needs: "document" },
  { label: "Download .docx", icon: "bi-file-earmark-word", action: { type: "download_document", format: "docx" }, qa: "qa-menu-download-docx", needs: "document" },
  { label: "Settings", icon: "bi-gear", action: { type: "open_dialog", dialog: "settings" }, qa: "qa-menu-settings" },
  { label: "Help", icon: "bi-question-circle", action: { type: "open_dialog", dialog: "help" }, qa: "qa-menu-help" },
  { label: "Send feedback", icon: "bi-chat-heart", action: { type: "draft_feedback" }, qa: "qa-menu-feedback" },
  { label: "Diagnostic log", icon: "bi-bug", action: { type: "download_diagnostics" }, qa: "qa-menu-diagnostics" },
  { label: "Back to the home page", icon: "bi-house", action: { type: "go_home" }, qa: "qa-menu-home", needs: "workspace", wide: true },
];

const THEMES: { key: Theme; label: string }[] = [
  { key: "system", label: "System" },
  { key: "light", label: "Light" },
  { key: "dark", label: "Dark" },
];

const SORTS: { key: SortKey; label: string }[] = [
  { key: "updated", label: "Updated" },
  { key: "created", label: "Created" },
  { key: "name", label: "Name" },
];

const FOCUSABLE =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

function DialogFrame({
  title,
  qa,
  onClose,
  bodyRef,
  children,
}: {
  title: string;
  qa: string;
  onClose: () => void;
  bodyRef: RefObject<HTMLDivElement>;
  children: ReactNode;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  // The scrolling body for the scroll indicator, which needs it after mount.
  const [body, setBody] = useState<HTMLDivElement | null>(null);
  useEffect(() => setBody(bodyRef.current), [bodyRef]);

  // Accessibility: on open, remember the trigger and move focus into the dialog;
  // trap Tab within it so keyboard/AT users cannot tab out to the (inert) page
  // behind the modal; on close (unmount), restore focus to the trigger. Escape
  // is handled at the DialogHost level. A `key` on each DialogFrame remounts this
  // effect when the user switches dialogs, so focus moves in for the new one.
  useEffect(() => {
    const panel = panelRef.current;
    if (!panel) return;
    const trigger = document.activeElement as HTMLElement | null;

    const focusables = (): HTMLElement[] =>
      Array.from(panel.querySelectorAll<HTMLElement>(FOCUSABLE)).filter(
        (el) => !el.hasAttribute("disabled"),
      );

    // Move focus to the first control (fall back to the panel itself).
    (focusables()[0] ?? panel).focus();

    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Tab") return;
      const items = focusables();
      if (items.length === 0) {
        e.preventDefault();
        panel.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement;
      if (e.shiftKey && (active === first || active === panel)) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && active === last) {
        e.preventDefault();
        first.focus();
      }
    };
    panel.addEventListener("keydown", onKey);
    return () => {
      panel.removeEventListener("keydown", onKey);
      // Restore focus to whatever opened the dialog, if it is still in the DOM.
      if (trigger && document.contains(trigger)) trigger.focus();
    };
  }, []);

  return (
    <div
      className="qa-dialog-backdrop fixed inset-0 z-50 grid place-items-center bg-black/40 p-4 dark:bg-black/60"
      onClick={onClose}
    >
      <div
        ref={panelRef}
        role="dialog"
        aria-modal="true"
        aria-label={title}
        tabIndex={-1}
        className={cx(
          qa,
          "qa-dialog flex max-h-[80dvh] w-full max-w-md flex-col rounded-xl bg-white p-4 shadow-xl outline-none dark:bg-slate-800 dark:shadow-none",
        )}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="mb-3 flex items-center justify-between">
          <h2 className="text-base font-semibold text-gray-800 dark:text-slate-100">{title}</h2>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close dialog"
            className="qa-dialog-close btn bg-gray-100 px-2 py-1 text-gray-600 dark:bg-slate-700 dark:text-slate-300"
          >
            ✕
          </button>
        </div>
        {/* The body reaches into the panel's right padding, so its bar sits in that
            gutter, clear of the content. */}
        <div className="relative -mr-3 flex min-h-0 flex-col">
          <div ref={bodyRef} className="qa-dialog-body min-h-0 overflow-y-auto pr-3">
            {children}
          </div>
          <ScrollIndicator scroller={body} narrow />
        </div>
      </div>
    </div>
  );
}

const itemClass =
  "btn w-full bg-gray-100 px-3 py-2 text-left text-sm text-gray-700 dark:bg-slate-700 dark:text-slate-200";

export function DialogHost() {
  const api = useStoreApi();
  const openDialog = useAppStore((s) => s.app.openDialog);
  const documents = useAppStore((s) => s.app.documents);
  const hasDocument = useAppStore((s) => s.app.activeDocument !== null);
  const onHome = useAppStore((s) => s.screen === "home");
  const history = useAppStore((s) => s.app.history);
  const loadSort = useAppStore((s) => s.app.settings.loadDocSort);
  const settings = useAppStore((s) => s.app.settings);
  const feedback = useAppStore((s) => s.app.feedback);
  const scrollCommand = useAppStore((s) => s.scrollCommand);
  const account = useAccount();
  const bodyRef = useRef<HTMLDivElement>(null);

  const close = () => api.getState().dispatch({ type: "close_dialog" });

  // Voice scrolls of the open dialog's body. They run here, in the always-mounted host,
  // so a dialog that mounts later never replays an older command.
  useEffect(() => {
    const body = bodyRef.current;
    if (!body || !scrollCommand || scrollCommand.target !== "dialog") return;
    // 20px is one line of the dialogs' text-sm.
    body.scrollTop = scrollCommandTop(body, scrollCommand, 20);
  }, [scrollCommand]);

  // Re-render each minute while a dialog with ages shows, so "7 minutes ago" stays true.
  const [, tick] = useReducer((n: number) => n + 1, 0);
  useEffect(() => {
    if (openDialog !== "history" && openDialog !== "load") return;
    const id = setInterval(tick, 60_000);
    return () => clearInterval(id);
  }, [openDialog]);

  useEffect(() => {
    if (!openDialog) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openDialog]);

  if (!openDialog) return null;
  const dispatch = (action: Action) => api.getState().dispatch(action);
  const clock = userClock();

  if (openDialog === "menu") {
    return (
      <DialogFrame key="menu" title="Menu" qa="qa-dialog-menu" onClose={close} bodyRef={bodyRef}>
        {account && (
          <p className="qa-menu-account mb-2 truncate text-xs text-gray-500 dark:text-slate-400">
            Logged in as <span className="font-medium text-gray-700 dark:text-slate-200">{account.email}</span>
          </p>
        )}
        <div className="grid grid-cols-2 gap-1">
          {MENU_ITEMS.map((item) => (
            <button
              key={item.qa}
              type="button"
              disabled={item.needs !== undefined && (onHome || (item.needs === "document" && !hasDocument))}
              className={cx(
                item.qa,
                itemClass,
                item.wide && "col-span-2",
                "flex items-center gap-2 leading-tight disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:filter-none",
              )}
              onClick={() => dispatch(item.action)}
            >
              <i className={cx("qa-menu-icon bi", item.icon)} aria-hidden="true" />
              {item.label}
            </button>
          ))}
        </div>
      </DialogFrame>
    );
  }

  if (openDialog === "help") {
    return (
      <DialogFrame key="help" title="Help" qa="qa-dialog-help" onClose={close} bodyRef={bodyRef}>
        <div className="qa-help-body flex flex-col gap-4 text-sm text-gray-600 dark:text-slate-300">
          <p>
            {COMMANDS_INTRO} Every control here also works with mouse and keyboard.
          </p>
          <WakeWordCallout />
          <CommandList />
        </div>
      </DialogFrame>
    );
  }

  if (openDialog === "settings") {
    const updateSettings = (patch: Partial<typeof settings>) =>
      api.getState().updateSettings(patch);
    return (
      <DialogFrame key="settings" title="Settings" qa="qa-dialog-settings" onClose={close} bodyRef={bodyRef}>
        <div className="qa-settings-body flex flex-col gap-4 text-sm">
          <fieldset className="qa-settings-theme flex flex-col gap-2">
            <legend className="font-medium text-gray-700 dark:text-slate-200">Theme</legend>
            <div className="flex gap-1">
              {THEMES.map((t) => (
                <button
                  key={t.key}
                  type="button"
                  onClick={() => updateSettings({ theme: t.key })}
                  data-active={settings.theme === t.key}
                  aria-pressed={settings.theme === t.key}
                  className={cx(
                    `qa-settings-theme-${t.key} btn px-3 py-1.5 text-sm`,
                    settings.theme === t.key
                      ? "bg-blue-500 text-white dark:bg-blue-600"
                      : "bg-gray-100 text-gray-600 dark:bg-slate-700 dark:text-slate-300",
                  )}
                >
                  {t.label}
                </button>
              ))}
            </div>
          </fieldset>

          <label className="qa-settings-sfx flex items-center justify-between gap-3">
            <span className="font-medium text-gray-700 dark:text-slate-200">Sound effects</span>
            <input
              type="checkbox"
              className="qa-settings-sfx-input h-4 w-4"
              checked={settings.sfxEnabled}
              onChange={(e) => updateSettings({ sfxEnabled: e.target.checked })}
            />
          </label>

          <label className="qa-settings-silence flex items-center justify-between gap-3">
            <span className="text-gray-700 dark:text-slate-200">Silence threshold (ms)</span>
            <input
              type="number"
              min={0}
              step={50}
              className="qa-settings-silence-input w-24 rounded border border-gray-300 bg-white px-2 py-1 text-right dark:border-slate-600 dark:bg-slate-900"
              value={settings.silenceThresholdMs}
              onChange={(e) => updateSettings({ silenceThresholdMs: e.target.valueAsNumber })}
            />
          </label>

          <label className="qa-settings-optimistic flex items-center justify-between gap-3">
            <span className="text-gray-700 dark:text-slate-200">Optimistic-send delay (ms)</span>
            <input
              type="number"
              min={0}
              step={50}
              className="qa-settings-optimistic-input w-24 rounded border border-gray-300 bg-white px-2 py-1 text-right dark:border-slate-600 dark:bg-slate-900"
              value={settings.optimisticSendMs}
              onChange={(e) => updateSettings({ optimisticSendMs: e.target.valueAsNumber })}
            />
          </label>

          <label className="qa-settings-compact flex items-center justify-between gap-3">
            <span className="text-gray-700 dark:text-slate-200">Chat compaction threshold</span>
            <input
              type="number"
              min={1}
              step={1}
              className="qa-settings-compact-input w-24 rounded border border-gray-300 bg-white px-2 py-1 text-right dark:border-slate-600 dark:bg-slate-900"
              value={settings.chatCompactThreshold}
              onChange={(e) => updateSettings({ chatCompactThreshold: e.target.valueAsNumber })}
            />
          </label>

          {/* Click-only on purpose: signing back in takes clicks or typing, so a misheard voice command must never sign the user out. */}
          <button
            type="button"
            className="qa-settings-signout btn self-start bg-gray-100 px-3 py-1.5 text-sm text-gray-700 dark:bg-slate-700 dark:text-slate-200"
            onClick={() => void api.getState().signOut()}
          >
            Sign out
          </button>
        </div>
      </DialogFrame>
    );
  }

  if (openDialog === "feedback") {
    if (!feedback) throw new Error("The feedback dialog is open with no draft.");
    return (
      <DialogFrame key="feedback" title="Send feedback" qa="qa-dialog-feedback" onClose={close} bodyRef={bodyRef}>
        <div className="flex flex-col gap-3 text-sm text-gray-700 dark:text-slate-200">
          <p className="text-gray-600 dark:text-slate-300">
            Tell the developer what works, what doesn't, or what you wish Yammer did. Say "send it" when it reads right.
          </p>
          <textarea
            aria-label="Your feedback"
            className="qa-feedback-message min-h-32 w-full rounded border border-gray-300 bg-white p-2 dark:border-slate-600 dark:bg-slate-900"
            value={feedback.message}
            onChange={(e) => dispatch({ type: "draft_feedback", message: e.target.value })}
          />
          <label className="flex gap-2">
            <input
              type="checkbox"
              className="qa-feedback-log mt-0.5 h-4 w-4 shrink-0"
              checked={feedback.includeSessionLog}
              onChange={(e) => dispatch({ type: "draft_feedback", includeSessionLog: e.target.checked })}
            />
            <span>
              Include my session log
              <span className="block text-xs text-gray-500 dark:text-slate-400">
                The open document's full text and edit history, and what you said to Yammer while working on it. It helps track down bugs.
              </span>
            </span>
          </label>
          <button
            type="button"
            className="qa-feedback-send btn self-end bg-blue-500 px-4 py-2 text-white disabled:cursor-not-allowed disabled:opacity-40 dark:bg-blue-600"
            disabled={!feedback.message.trim()}
            onClick={() => dispatch({ type: "send_feedback" })}
          >
            Send
          </button>
        </div>
      </DialogFrame>
    );
  }

  if (openDialog === "load") {
    return (
      <DialogFrame key="load" title="Load document" qa="qa-dialog-load" onClose={close} bodyRef={bodyRef}>
        <div className="qa-load-sorts mb-3 flex gap-1">
          {SORTS.map((s) => (
            <button
              key={s.key}
              type="button"
              onClick={() => dispatch({ type: "open_dialog", dialog: "load", sort: s.key })}
              className={cx(
                "qa-load-sort btn px-2.5 py-1 text-xs",
                loadSort === s.key
                  ? "bg-blue-500 text-white dark:bg-blue-600"
                  : "bg-gray-100 text-gray-600 dark:bg-slate-700 dark:text-slate-300",
              )}
              data-active={loadSort === s.key}
            >
              {s.label}
            </button>
          ))}
        </div>
        <ul className="qa-load-list flex flex-col gap-1">
          {documents.length === 0 ? (
            <li className="qa-load-empty px-3 py-2 text-sm text-gray-400">No documents yet.</li>
          ) : (
            documents.map((d) => (
              <li key={d.id}>
                <button
                  type="button"
                  className={cx("qa-load-item", itemClass)}
                  data-doc-id={d.id}
                  onClick={() => dispatch({ type: "load_document", documentId: d.id })}
                >
                  <span className="qa-load-item-name font-medium">{d.name}</span>
                  <span className="qa-load-item-age ml-2 text-xs text-gray-400">
                    updated {formatAge(d.updatedAt, clock)}
                  </span>
                </button>
              </li>
            ))
          )}
        </ul>
      </DialogFrame>
    );
  }

  // history
  const newestFirst = [...history].reverse();
  return (
    <DialogFrame key="history" title="Edit history" qa="qa-dialog-history" onClose={close} bodyRef={bodyRef}>
      <ul className="qa-history-list flex flex-col gap-0.5">
        {newestFirst.length === 0 ? (
          <li className="qa-history-empty px-3 py-2 text-sm text-gray-400">No history yet.</li>
        ) : (
          newestFirst.map((v) => (
            <li
              key={v.id}
              className="qa-history-item flex items-center justify-between gap-2 rounded px-3 py-1 text-sm"
              data-version-id={v.id}
            >
              <span className="min-w-0">
                <span className="qa-history-summary text-gray-700 dark:text-slate-200">{v.summary}</span>
                <span className="qa-history-meta ml-2 text-xs text-gray-400">
                  v{v.seq} · {v.author} · {formatAge(v.createdAt, clock)}
                </span>
              </span>
              <button
                type="button"
                className="qa-history-restore btn shrink-0 bg-gray-100 px-2.5 py-1 text-xs text-gray-700 dark:bg-slate-700 dark:text-slate-200"
                onClick={() => dispatch({ type: "restore_version", seq: v.seq })}
              >
                Restore
              </button>
            </li>
          ))
        )}
      </ul>
    </DialogFrame>
  );
}
