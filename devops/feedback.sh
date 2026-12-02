#!/usr/bin/env bash
# Feedback sent from the app, read from the live database (read-only). No args lists the 20 newest; an id prints that
# report with its session log, e.g. npm run feedback -- 3f2a... The reader is apps/server/scripts/read-feedback.mjs.
. "$(cd "$(dirname "$0")" && pwd)/config.sh"
require_host
remote_sudo "'${NODE_BIN}' '${APP_DIR}/apps/server/scripts/read-feedback.mjs' '${DATA_DIR}/app.db' $(printf '%q ' "$@")"
