import type { StoreApi } from "zustand/vanilla";
import type { AppStore } from "./store/store";
import { getDefaultStore } from "./store/default-store";
import { StoreProvider, useAppStore } from "./store/context";
import { AppShell } from "./components/AppShell";
import { AuthGate } from "./components/AuthGate";
import { HomePage } from "./pages/home";
import { useTheme } from "./theme/useTheme";

// Root. Tests (and any embedder) inject a store and render the screens directly.
// The real app gates on sign-in first, then lazily builds the default store (so
// the heavy voice pipeline import only happens once authenticated).

export function App({ store }: { store?: StoreApi<AppStore> } = {}) {
  if (store) {
    return (
      <StoreProvider store={store}>
        <Screens />
      </StoreProvider>
    );
  }
  return (
    <AuthGate>
      <DefaultApp />
    </AuthGate>
  );
}

function DefaultApp() {
  const store = getDefaultStore();
  return (
    <StoreProvider store={store}>
      <Screens />
    </StoreProvider>
  );
}

/** The home page or the workspace. Leaving the workspace unmounts it; everything
 * it shows lives in the store, so it comes back as it was, apart from the editor's
 * scroll position and its keyboard undo. */
function Screens() {
  const theme = useAppStore((s) => s.app.settings.theme);
  const screen = useAppStore((s) => s.screen);
  useTheme(theme);
  return screen === "home" ? <HomePage /> : <AppShell />;
}
