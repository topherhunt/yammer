// Node entry point: one process serves BOTH the web client and the API on a
// single port.
//   /api/* and /auth/*  -> the Hono app (+ the /api/stt WebSocket upgrade)
//   everything else      -> the web client: Vite in middleware mode (dev, with
//                           HMR) or the built static bundle (prod).
// Same origin => no proxy, no VITE_API_BASE, and the Google OAuth redirect_uri
// is simply this server's origin. Fails loudly if a required env var is missing
// or a database migration cannot be applied.

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SERVER_ROOT } from "./paths";
import { getRequestListener } from "@hono/node-server";
import { createLlmProviderForModel, createSearchProvider } from "@yammer/providers";
import { buildApp } from "./app";
import { applyMigrations, readMigrations } from "./db/migrate";
import { createRepos } from "./db/repos";
import { drizzleOver, openSqlite } from "./db/sqlite";
import { llmModel } from "./llm-model";
import {
  createConcurrencyRegistry,
  sttLimitsFromEnv,
  type OpenSttUpstream,
} from "./stt/bridge";
import { openOpenAiUpstream } from "./stt/upstream";
import { attachSttUpgrade } from "./stt/upgrade";
import { configureAdminEmail, configureAlerts, reportError } from "./alerts";

configureAlerts(process.env.HEALTHCHECK_URL);
// Node's default for both is to print and exit; this alerts first, then exits (systemd restarts the service).
for (const event of ["uncaughtException", "unhandledRejection"] as const) {
  process.on(event, (err) => {
    void reportError(`Crashed (${event})`, err).then(() => process.exit(1));
  });
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required env var: ${name}`);
  return value;
}

const isProd = process.env.NODE_ENV === "production";
const port = Number(process.env.PORT ?? 3141);
const webRoot = fileURLToPath(new URL("../web/", SERVER_ROOT));
// Production sits behind Caddy on a shared host: bind to localhost only and build the
// OAuth callback from the public https URL.
const host = isProd ? requireEnv("HOST") : undefined;
const publicUrl = isProd ? requireEnv("PUBLIC_URL") : undefined;
// Dev without them only logs admin emails (alerts.ts).
configureAdminEmail(
  isProd ? requireEnv("MAILGUN_API_KEY") : process.env.MAILGUN_API_KEY,
  isProd ? requireEnv("ADMIN_EMAIL") : process.env.ADMIN_EMAIL,
);
// Comma-separated sign-in allowlist; unset or blank lets any Google account in.
const allowedEmailList = (process.env.ALLOWED_EMAILS ?? "")
  .split(",")
  .map((e) => e.trim().toLowerCase())
  .filter(Boolean);
const allowedEmails = allowedEmailList.length > 0 ? allowedEmailList : undefined;

const sqlite = openSqlite(requireEnv("DATABASE_PATH"));
const migrated = applyMigrations(sqlite, readMigrations());
if (migrated.length > 0) {
  // eslint-disable-next-line no-console
  console.log(`Applied migrations: ${migrated.join(", ")}`);
}
const repos = createRepos(drizzleOver(sqlite));
const openaiApiKey = requireEnv("OPENAI_API_KEY");
const llm = createLlmProviderForModel(llmModel(), {
  openai: openaiApiKey,
  anthropic: process.env.ANTHROPIC_API_KEY,
});
const search = createSearchProvider({ apiKey: requireEnv("TAVILY_API_KEY") });

const app = buildApp({ repos, llm, search, publicUrl, allowedEmails });
// Deploy and status scripts poll this; it proves the process serves AND the database answers.
app.get("/health", (c) => {
  sqlite.prepare("SELECT 1").get();
  return c.json({ ok: true });
});

// STT WebSocket proxy: the key stays here; the browser only ever talks to us.
const sttLimits = sttLimitsFromEnv();
const sttConcurrency = createConcurrencyRegistry(sttLimits.maxPerUser);
const openSttUpstream: OpenSttUpstream = (params) =>
  openOpenAiUpstream({
    apiKey: openaiApiKey,
    model: process.env.STT_MODEL ?? "gpt-realtime-whisper",
    sampleRate: params.sampleRate,
    latency: params.latency,
  });

const honoListener = getRequestListener(app.fetch);
const isApiPath = (url: string): boolean =>
  url.startsWith("/api") || url.startsWith("/auth") || url === "/health";

let requestHandler: http.RequestListener;

if (isProd) {
  // Prod: the Hono app also serves the built bundle + SPA fallback. API/auth
  // routes are registered first, so they always win; everything else is static.
  const { serveStatic } = await import("@hono/node-server/serve-static");
  const { readFile } = await import("node:fs/promises");
  const distDir = path.join(webRoot, "dist");
  app.use("/*", serveStatic({ root: path.relative(process.cwd(), distDir) }));
  app.notFound(async (c) =>
    c.html(await readFile(path.join(distDir, "index.html"), "utf8")),
  );
  requestHandler = honoListener;
} else {
  // Dev: Vite in middleware mode serves the client (with HMR). HMR runs on its
  // own ws port so it never collides with our /api/stt upgrade.
  const { createServer } = await import("vite");
  const vite = await createServer({
    root: webRoot,
    appType: "spa",
    server: { middlewareMode: true, hmr: { port: 24679 } },
  });
  requestHandler = (req, res) => {
    if (isApiPath(req.url ?? "/")) return honoListener(req, res);
    vite.middlewares(req, res, () => {
      res.statusCode = 404;
      res.end("Not found");
    });
  };
}

const server = http.createServer(requestHandler);
attachSttUpgrade(server, {
  repos,
  allowedOrigin: publicUrl ? new URL(publicUrl).origin : undefined,
  openUpstream: openSttUpstream,
  limits: sttLimits,
  concurrency: sttConcurrency,
});
server.listen(port, host, () => {
  // eslint-disable-next-line no-console
  console.log(
    `Yammer listening on http://${host ?? "localhost"}:${port}/  (${isProd ? "production" : "dev"})`,
  );
});
