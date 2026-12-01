// HTTP -> WebSocket upgrade wiring for GET /api/stt, bolted onto the Node http
// server from @hono/node-server (Hono's fetch adapter can't own the raw upgrade).
// This is thin transport glue: authenticate the cookie, complete the ws handshake,
// then hand every frame to the pure, unit-tested bridge. All the protocol + cost
// logic lives in bridge.ts; the socket handling here is not unit-tested (it would
// need real sockets) and is covered by the live voice build.

import type { Server as HttpServer } from "node:http";
import type { ServerType } from "@hono/node-server";
import { WebSocketServer, type WebSocket } from "ws";
import {
  createSttBridge,
  type OpenSttUpstream,
  type SttClientChannel,
  type SttConcurrencyRegistry,
  type SttLimits,
} from "./bridge";
import { authenticateSession, SESSION_COOKIE } from "../auth/session";
import type { Repos } from "../db/repos";
import { dailySpend, overCap } from "../spend";

export interface SttUpgradeDeps {
  repos: Repos;
  /** The only browser Origin allowed to open /api/stt (the public site, in production); undefined skips the check (dev). */
  allowedOrigin: string | undefined;
  openUpstream: OpenSttUpstream;
  limits: SttLimits;
  concurrency: SttConcurrencyRegistry;
}

const STT_PATH = "/api/stt";

/** Parse a single cookie value out of a raw `Cookie:` header. */
function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return null;
}

/** The authenticated user id for an upgrade request, by the same check sessionMiddleware runs for HTTP; null when unauthenticated. */
async function authenticateUpgrade(
  repos: Repos,
  cookieHeader: string | undefined,
): Promise<string | null> {
  const user = await authenticateSession(repos, readCookie(cookieHeader, SESSION_COOKIE));
  return user ? user.id : null;
}

/** Adapt a live ws socket to the bridge's client channel (protocol -> JSON text). */
function wsClientChannel(ws: WebSocket): SttClientChannel {
  return {
    send: (message) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(message));
    },
    close: (code) => ws.close(code),
  };
}

/**
 * Attach the STT WebSocket upgrade handler to `server`. Non-/api/stt upgrade
 * attempts and (in production) other origins are refused at the socket level; /api/stt completes the handshake and
 * then defers entirely to the bridge (which itself refuses unauthenticated,
 * over-spend-cap or over-concurrency sessions with a `closed` frame and no upstream).
 */
export function attachSttUpgrade(server: ServerType, deps: SttUpgradeDeps): void {
  const wss = new WebSocketServer({ noServer: true });

  // @hono/node-server returns the plain http.Server here (we pass no http2
  // options), which is the only variant that emits the `upgrade` we handle.
  const httpServer = server as HttpServer;
  httpServer.on("upgrade", (req, socket, head) => {
    // req.url is a path (+query); the host is irrelevant for the path check.
    const pathname = (req.url ?? "").split("?")[0];
    if (pathname !== STT_PATH) {
      socket.destroy();
      return;
    }
    // Another site's page could otherwise open the socket with this site's cookie (sibling subdomains count as same-site).
    if (deps.allowedOrigin !== undefined && req.headers.origin !== deps.allowedOrigin) {
      socket.destroy();
      return;
    }

    authenticateUpgrade(deps.repos, req.headers.cookie)
      .then(async (userId) => {
        const overSpendCap = userId !== null && overCap(await dailySpend(deps.repos, userId));
        wss.handleUpgrade(req, socket, head, (ws) => {
          const bridge = createSttBridge({
            client: wsClientChannel(ws),
            userId,
            overSpendCap,
            openUpstream: deps.openUpstream,
            limits: deps.limits,
            concurrency: deps.concurrency,
          });
          ws.on("message", (data, isBinary) =>
            bridge.onClientMessage(data, isBinary),
          );
          ws.on("close", () => bridge.onClientClose());
          ws.on("error", () => bridge.onClientClose());
        });
      })
      .catch((err: unknown) => {
        // authenticateUpgrade or the spend lookup can reject: the DB may throw (transient outage)
        // or getSessionSecret() may throw (missing SESSION_SECRET). Without this
        // catch the rejection is unhandled (fatal under strict handlers) and the raw
        // socket is left open, leaking an FD. Destroy it and log; never rethrow.
        // eslint-disable-next-line no-console
        console.error("STT upgrade authentication failed:", err);
        socket.destroy();
      });
  });
}
