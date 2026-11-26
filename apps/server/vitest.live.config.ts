import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

// Dedicated config for the opt-in live-API tier. It matches ONLY *.live.ts, so it
// is invoked deliberately (`pnpm --filter @yammer/server eval:live`) and never by
// the default `pnpm test` (whose glob is src/**/*.test.ts). API keys come from
// apps/server/.env (the same file `pnpm dev` reads). The live suites self-gate on
// YAMMER_LIVE=1 plus the provider's key and skip -- free -- otherwise.
export default defineConfig({
  test: {
    include: ["src/**/*.live.ts"],
    environment: "node",
    env: loadEnv("test", __dirname, ""),
    // Real network calls: give a run room and never bail early, so the cost
    // report + ledger line still run after a slow or failing case.
    testTimeout: 60_000,
  },
});
