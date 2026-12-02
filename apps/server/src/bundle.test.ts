// Smoke test of the production bundle (dist/index.mjs), which bundling can break in ways the source-level tests never
// see. Dummy keys and an invalid `start` message: no upstream ever opens, so it costs nothing.

import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SESSION_COOKIE, signSession } from "./auth/session";
import { openSqlite } from "./db/sqlite";

const serverRoot = fileURLToPath(new URL("..", import.meta.url));
const SECRET = "bundle-test-secret";

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as { port: number };
      probe.close(() => resolve(port));
    });
    probe.on("error", reject);
  });
}

describe("production bundle", () => {
  let child: ChildProcess;
  let output = "";
  let port: number;
  let tmp: string;

  beforeAll(async () => {
    // `pnpm build`'s command, outside vitest: Vite stubs a missing optional dependency differently when NODE_ENV=test.
    execFileSync(process.execPath, ["node_modules/vite/bin/vite.js", "build", "-c", "vite.build.config.ts", "--logLevel", "silent"], {
      cwd: serverRoot,
      env: { PATH: process.env.PATH },
    });
    tmp = mkdtempSync(path.join(tmpdir(), "yammer-bundle-"));
    port = await freePort();
    // A fresh env, not process.env: real API keys must never reach this process.
    child = spawn(process.execPath, [path.join(serverRoot, "dist/index.mjs")], {
      cwd: serverRoot,
      env: {
        PATH: process.env.PATH,
        NODE_ENV: "production",
        HOST: "127.0.0.1",
        PORT: String(port),
        PUBLIC_URL: `http://127.0.0.1:${port}`,
        DATABASE_PATH: path.join(tmp, "app.db"),
        SESSION_SECRET: SECRET,
        OPENAI_API_KEY: "unused",
        ANTHROPIC_API_KEY: "unused",
        TAVILY_API_KEY: "unused",
        MAILGUN_API_KEY: "unused",
        ADMIN_EMAIL: "admin@example.com",
      },
    });
    child.stdout!.on("data", (d) => (output += d));
    child.stderr!.on("data", (d) => (output += d));
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`bundle never started:\n${output}`)), 15_000);
      child.stdout!.on("data", () => {
        if (output.includes("Yammer listening")) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.on("exit", (code) => reject(new Error(`bundle exited (${code}) at startup:\n${output}`)));
    });
  }, 60_000);

  afterAll(() => {
    child?.kill();
    if (tmp) rmSync(tmp, { recursive: true, force: true });
  });

  it("answers a browser-sized /api/stt frame from a signed-in user, and keeps running", async () => {
    const sqlite = openSqlite(path.join(tmp, "app.db"));
    sqlite.exec(
      `INSERT INTO "users" ("id", "google_sub", "email", "name", "created_at", "settings") VALUES ('u1', 'g', 'e', 'n', 'c', '{}')`,
    );
    sqlite.close();

    const ws = new WebSocket(`ws://127.0.0.1:${port}/api/stt`, {
      headers: { Cookie: `${SESSION_COOKIE}=${signSession("u1", 0, SECRET)}`, Origin: `http://127.0.0.1:${port}` },
    });
    const messages: unknown[] = [];
    ws.on("message", (data) => messages.push(JSON.parse(String(data))));
    ws.on("open", () => ws.send(JSON.stringify({ type: "start", sampleRate: "not a number", padding: "x".repeat(100) })));
    await new Promise((resolve) => ws.on("close", resolve));

    expect(messages, output).toEqual([
      { type: "error", message: "invalid control message" },
      { type: "closed", reason: "server_error" },
    ]);
    expect(child.exitCode, output).toBeNull();
  }, 20_000);
});
