// Loads apps/server/.env for `pnpm dev` (existing env vars win). Not `--env-file`: in
// watch mode Node watches the env file's whole folder, and the SQLite writes under
// data/ would restart the server in a loop.
import { fileURLToPath } from "node:url";

process.loadEnvFile(fileURLToPath(new URL("../.env", import.meta.url)));
