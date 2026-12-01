// HTTP-only signed session cookies + the middleware that guards every data route.
// Fails explicitly: a missing SESSION_SECRET throws (never a silent insecure
// default), and any unverifiable / expired / unknown-user / logged-out cookie is a
// hard 401. Logout increments the user's sessionVersion, which ends every cookie
// signed with an older one.

import { createHmac, timingSafeEqual } from "node:crypto";
import type { Context, MiddlewareHandler, Next } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Repos, User } from "../db/repos";

// Make c.get("user") / c.set("user", ...) type-safe across all handlers.
declare module "hono" {
  interface ContextVariableMap {
    user: User;
  }
}

export const SESSION_COOKIE = "yammer_session";
const MAX_AGE_MS = 1000 * 60 * 60 * 24 * 30; // 30 days

export function getSessionSecret(): string {
  const secret = process.env.SESSION_SECRET;
  if (!secret) throw new Error("Missing required env var: SESSION_SECRET");
  return secret;
}

/** Sign `${payloadB64}.${hmac}`; payload carries the user id, session version and issued-at. */
export function signSession(
  userId: string,
  sessionVersion: number,
  secret: string,
  iat: number = Date.now(),
): string {
  const payload = Buffer.from(JSON.stringify({ uid: userId, ver: sessionVersion, iat })).toString(
    "base64url",
  );
  const sig = createHmac("sha256", secret).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

/** Verify signature + age; returns the signed user id and session version, or null (never throws on bad input). */
export function verifySession(
  token: string,
  secret: string,
  maxAgeMs: number = MAX_AGE_MS,
): { uid: string; ver: number } | null {
  const dot = token.indexOf(".");
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const sig = token.slice(dot + 1);
  const expected = createHmac("sha256", secret)
    .update(payload)
    .digest("base64url");
  const got = Buffer.from(sig);
  const want = Buffer.from(expected);
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;

  let parsed: { uid?: unknown; ver?: unknown; iat?: unknown };
  try {
    parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed.uid !== "string" || typeof parsed.ver !== "number" || typeof parsed.iat !== "number") {
    return null;
  }
  if (Date.now() - parsed.iat > maxAgeMs) return null;
  return { uid: parsed.uid, ver: parsed.ver };
}

/** The user a session cookie belongs to, or null unless it verifies, the user exists and the session was not logged out. */
export async function authenticateSession(repos: Repos, token: string | null | undefined): Promise<User | null> {
  if (!token) return null;
  const session = verifySession(token, getSessionSecret());
  if (!session) return null;
  const user = await repos.users.findById(session.uid);
  return user && user.sessionVersion === session.ver ? user : null;
}

export function setSessionCookie(c: Context, user: User): void {
  setCookie(c, SESSION_COOKIE, signSession(user.id, user.sessionVersion, getSessionSecret()), {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    maxAge: Math.floor(MAX_AGE_MS / 1000),
    secure: process.env.NODE_ENV === "production",
  });
}

export function clearSessionCookie(c: Context): void {
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

/** Guards `/api/*`: verifies the cookie and loads the user onto the context. */
export function sessionMiddleware(repos: Repos): MiddlewareHandler {
  return async (c: Context, next: Next) => {
    const user = await authenticateSession(repos, getCookie(c, SESSION_COOKIE));
    if (!user) return c.json({ error: "unauthorized" }, 401);
    c.set("user", user);
    await next();
    return;
  };
}

/** The authenticated user; throws if the guard middleware did not run first. */
export function requireUser(c: Context): User {
  const user = c.get("user");
  if (!user) {
    throw new Error("No authenticated user on context (session guard missing).");
  }
  return user;
}
