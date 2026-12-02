import { useAppStore } from "../store/context";

/** The store's notice (e.g. "Feedback sent") as a toast, on either screen. */
export function Notice() {
  const notice = useAppStore((s) => s.notice);
  if (!notice) return null;
  return (
    <p
      role="status"
      className="qa-notice fixed left-1/2 top-4 z-[60] -translate-x-1/2 rounded-lg bg-gray-900 px-4 py-2 text-sm text-white shadow-lg dark:bg-slate-100 dark:text-slate-900"
    >
      {notice}
    </p>
  );
}
