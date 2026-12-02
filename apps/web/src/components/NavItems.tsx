import { useAccount } from "../account";
import { useStoreApi } from "../store/context";

// Pieces shared by the workspace header and the signed-in home page's nav.

export function MenuToggle() {
  const api = useStoreApi();
  return (
    <button
      type="button"
      aria-label="Open menu"
      className="qa-menu-button btn bg-gray-100 px-2 py-1.5 text-gray-700 dark:bg-slate-800 dark:text-slate-200"
      onClick={() => api.getState().dispatch({ type: "open_dialog", dialog: "menu" })}
    >
      ☰
    </button>
  );
}

/** The signed-in account's name; nothing where there is no account (mock demo, tests). */
export function AccountName() {
  const account = useAccount();
  if (!account) return null;
  return <span className="qa-nav-account min-w-0 truncate text-sm text-gray-500 dark:text-slate-400">{account.name}</span>;
}
