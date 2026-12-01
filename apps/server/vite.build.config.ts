import { defineConfig } from "vite";

// `pnpm build`: bundles the server and every dependency into dist/index.mjs, so the
// host runs it with a bare `node` and no node_modules. The bundle must stay one
// directory below apps/server: src/paths.ts resolves the migrations and the web
// build from there.
export default defineConfig({
  build: {
    ssr: "src/index.ts",
    outDir: "dist",
    emptyOutDir: true,
    target: "node22",
    rollupOptions: {
      // Dev-only (Vite middleware mode); production never loads it.
      external: ["vite"],
      output: { entryFileNames: "index.mjs" },
    },
  },
  ssr: { noExternal: true },
  // ws's optional native `bufferutil` isn't installed, and Vite bundles it as an empty object that ws's try/require
  // accepts, so the first browser frame crashed the process. This is ws's documented switch for its JS fallback.
  define: { "process.env.WS_NO_BUFFER_UTIL": JSON.stringify("1") },
});
