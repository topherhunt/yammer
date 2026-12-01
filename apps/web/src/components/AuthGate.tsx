import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { AccountContext } from "../account";

// Auth gate for the real app: the server requires a signed-in session for every
// /api call and the /api/stt WebSocket, so we check /api/me on load and show the
// homepage (Google sign-in, plus log in / sign up with an email and password) until
// the user is authenticated. The backend-less mock demo (VITE_MOCK) and
// injected-store tests skip this entirely.

type AuthState = { kind: "loading" } | { kind: "anon" } | { kind: "authed"; email: string | null };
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
      setState({ kind: "authed", email: null });
      return;
    }
    let alive = true;
    fetch("/api/me", { credentials: "include" })
      .then(async (r) => {
        if (!r.ok) return { kind: "anon" } as const;
        const { user } = (await r.json()) as { user: { email: string } };
        return { kind: "authed", email: user.email } as const;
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
    return <AccountContext.Provider value={state.email}>{children}</AccountContext.Provider>;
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
    <div className="qa-signin-screen flex h-screen flex-col bg-white text-gray-900 dark:bg-slate-900 dark:text-slate-100">
      <nav className="qa-home-nav flex items-center justify-between border-b border-gray-200 px-4 py-3 dark:border-slate-700">
        <button type="button" className="qa-nav-home text-lg font-semibold" onClick={() => setView("home")}>
          Yammer
        </button>
        <div className="flex gap-2">
          {navButton("login", "Log in", "qa-nav-login", "bg-gray-100 text-gray-700 dark:bg-slate-700 dark:text-slate-200")}
          {navButton("signup", "Sign up", "qa-nav-signup", "bg-blue-500 text-white dark:bg-blue-600")}
        </div>
      </nav>
      <main className="grid flex-1 place-items-center p-6">
        {view === "home" ? (
          <div className="flex flex-col items-center gap-6 text-center">
            <h1 className="text-3xl font-semibold">Yammer</h1>
            <p className="max-w-xs text-sm text-gray-500 dark:text-slate-400">
              Write, edit, and research with your voice. Sign in to continue.
            </p>
            <a
              href="/auth/google"
              className="qa-signin btn bg-blue-500 px-6 py-3 text-base font-medium text-white dark:bg-blue-600"
            >
              Sign in with Google
            </a>
          </div>
        ) : (
          <PasswordForm key={view} mode={view} onSignedIn={(email) => setState({ kind: "authed", email })} />
        )}
      </main>
    </div>
  );
}

function PasswordForm({ mode, onSignedIn }: { mode: "login" | "signup"; onSignedIn: (email: string) => void }) {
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
      const body = (await res.json()) as { user?: { email: string }; error?: string };
      if (res.ok && body.user) {
        onSignedIn(body.user.email);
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
