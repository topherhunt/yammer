import { useEffect, useState, type ReactNode } from "react";
import type { Settings, Theme } from "@yammer/shared";
import { useTheme } from "../theme/useTheme";
import { HomeLayout, SiteFooter } from "./home";

// Shell for the public pages routed in main.tsx (About, Privacy, Terms). They
// render outside the app's store, so they read the theme themselves: the signed-in
// account's saved setting, or the browser's light/dark preference when signed out.

function useAccountTheme(): Theme {
  const [theme, setTheme] = useState<Theme>("system");
  useEffect(() => {
    if (import.meta.env.VITE_MOCK === "1") return;
    let alive = true;
    fetch("/api/settings", { credentials: "include" })
      .then(async (r) => {
        if (r.status === 401) return; // signed out: follow the browser
        if (!r.ok) throw new Error(`GET /api/settings failed (${r.status})`);
        const { settings } = (await r.json()) as { settings: Settings };
        if (alive) setTheme(settings.theme);
      })
      .catch((err: unknown) => console.error("Could not load the saved theme", err));
    return () => {
      alive = false;
    };
  }, []);
  return theme;
}

export function StaticPage(props: { title: string; updated?: string; children: ReactNode }) {
  useTheme(useAccountTheme());
  return (
    <HomeLayout brandHref="/">
      <main className="qa-static-page mx-auto flex max-w-2xl flex-col px-6 py-12 text-slate-800 dark:text-slate-200">
        <h1 className="mb-2 text-3xl font-semibold">{props.title}</h1>
        {props.updated && <p className="mb-8 text-sm text-slate-500 dark:text-slate-400">Last updated: {props.updated}</p>}
        <div className="space-y-5 leading-relaxed">{props.children}</div>
        <div className="mt-16 flex justify-center">
          <SiteFooter home />
        </div>
      </main>
    </HomeLayout>
  );
}

export function H2(props: { children: ReactNode }) {
  return <h2 className="mt-8 text-xl font-semibold">{props.children}</h2>;
}
