import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { AccountContext, type Account } from "../account";
import { HomeContent, HomeLayout } from "../pages/home";

// Auth gate for the real app: the server requires a signed-in session for every
// /api call and the /api/stt WebSocket, so we check /api/me on load and show the
// home page (Google sign-in, plus log in / sign up with an email and password)
// until the user is authenticated. The backend-less mock demo (VITE_MOCK, no
// account) and injected-store tests skip this entirely.

type AuthState = { kind: "loading" } | { kind: "anon" } | { kind: "authed"; account: Account | null };
type View = "home" | "login" | "signup";

const inputClass =
  "w-full rounded border border-gray-300 bg-white px-3 py-2 text-base dark:border-slate-600 dark:bg-slate-800";

function FullScreen({ children }: { children: ReactNode }) {
  return (
    <div className="grid h-screen place-items-center bg-white p-6 text-gray-900 dark:bg-slate-900 dark:text-slate-100">
      {children}
    </div>
  );
}

export function AuthGate({ children }: { children: ReactNode }) {
  const [state, setState] = useState<AuthState>({ kind: "loading" });
  const [view, setView] = useState<View>("home");

  useEffect(() => {
    if (import.meta.env.VITE_MOCK === "1") {
      setState({ kind: "authed", account: null });
      return;
    }
    let alive = true;
    fetch("/api/me", { credentials: "include" })
      .then(async (r) => {
        if (!r.ok) return { kind: "anon" } as const;
        const { user } = (await r.json()) as { user: Account };
        return { kind: "authed", account: { email: user.email, name: user.name } } as const;
      })
      .catch(() => ({ kind: "anon" }) as const)
      .then((next) => {
        if (alive) setState(next);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (state.kind === "loading") {
    return (
      <FullScreen>
        <p className="text-sm text-gray-500" role="status">
          Loading Yammer…
        </p>
      </FullScreen>
    );
  }

  if (state.kind === "authed") {
    return <AccountContext.Provider value={state.account}>{children}</AccountContext.Provider>;
  }

  const navButton = (target: View, label: string, qa: string, extra: string) => (
    <button
      type="button"
      className={`${qa} btn px-3 py-1.5 text-sm ${extra}`}
      aria-current={view === target ? "page" : undefined}
      onClick={() => setView(target)}
    >
      {label}
    </button>
  );

  return (
    <HomeLayout
      onBrand={() => setView("home")}
      navRight={
        <div className="flex gap-2">
          {navButton("login", "Log in", "qa-nav-login", "bg-gray-100 text-gray-700 dark:bg-slate-700 dark:text-slate-200")}
          {navButton("signup", "Sign up", "qa-nav-signup", "bg-blue-500 text-white dark:bg-blue-600")}
        </div>
      }
    >
      {view === "home" ? (
        <HomeContent
          cta={
            <a
              href="/auth/google"
              className="qa-signin btn bg-blue-500 px-8 py-4 text-xl font-medium text-white shadow-lg dark:bg-blue-600"
            >
              Log in with Google
            </a>
          }
        />
      ) : (
        <main className="grid place-items-center p-6 pt-16">
          <PasswordForm key={view} mode={view} onSignedIn={(account) => setState({ kind: "authed", account })} />
        </main>
      )}
    </HomeLayout>
  );
}

function PasswordForm({ mode, onSignedIn }: { mode: "login" | "signup"; onSignedIn: (account: Account) => void }) {
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const title = mode === "login" ? "Log in" : "Sign up";

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/auth/${mode}`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ email, password }),
      });
      const body = (await res.json()) as { user?: Account; error?: string };
      if (res.ok && body.user) {
        onSignedIn({ email: body.user.email, name: body.user.name });
        return;
      }
      setError(body.error ?? `${title} failed (${res.status}).`);
    } catch (err) {
      setError(`${title} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    setBusy(false);
  }

  return (
    <form className={`qa-${mode}-form flex w-full max-w-xs flex-col gap-4`} onSubmit={(e) => void submit(e)}>
      <h1 className="text-2xl font-semibold">{title}</h1>
      <label className="flex flex-col gap-1 text-sm">
        Email
        <input
          type="email"
          required
          autoComplete="username"
          className={`qa-auth-email ${inputClass}`}
          value={email}
          onChange={(e) => setEmail(e.target.value)}
        />
      </label>
      <label className="flex flex-col gap-1 text-sm">
        Password
        <input
          type="password"
          required
          autoComplete={mode === "login" ? "current-password" : "new-password"}
          className={`qa-auth-password ${inputClass}`}
          value={password}
          onChange={(e) => setPassword(e.target.value)}
        />
      </label>
      {error && (
        <p className="qa-auth-error text-sm text-red-600 dark:text-red-400" role="alert">
          {error}
        </p>
      )}
      <button
        type="submit"
        disabled={busy}
        className="qa-auth-submit btn bg-blue-500 px-6 py-2.5 text-base font-medium text-white disabled:opacity-60 dark:bg-blue-600"
      >
        {title}
      </button>
      <a href="/auth/google" className="text-center text-sm text-blue-600 underline dark:text-blue-400">
        or sign in with Google
      </a>
    </form>
  );
}
