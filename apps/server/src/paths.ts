// apps/server/, as a file URL. Resolve every file-relative path from here, never
// from a module's own import.meta.url: the production build moves all modules into
// dist/index.mjs, which (like this file in src/) sits one level below apps/server.
export const SERVER_ROOT = new URL("../", import.meta.url);
