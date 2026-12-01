// Builds the Hono app from injected dependencies. Kept free of process/env/db
// construction so it can be instantiated in tests with mock repos + mock
// providers. The real wiring lives in index.ts.

import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { registerRoutes, type RouteDeps } from "./api/routes";
import { reportError } from "./alerts";

export function buildApp(deps: RouteDeps): Hono {
  const app = new Hono();
  // Hono's default handler, plus the alert.
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    void reportError(`${c.req.method} ${c.req.path} failed`, err);
    return c.text("Internal Server Error", 500);
  });
  registerRoutes(app, deps);
  return app;
}
