#!/usr/bin/env bash
# Upload devops/production.env (gitignored) to the host's ENV_FILE, readable only by root and the app user.
. "$(cd "$(dirname "$0")" && pwd)/config.sh"
require_host
SRC="${_config_dir}/production.env"
[ -f "${SRC}" ] || { echo "ERROR: ${SRC} not found. Copy production.env.example and fill it in." >&2; exit 1; }
for var in ALLOWED_EMAILS GOOGLE_CLIENT_ID GOOGLE_CLIENT_SECRET SESSION_SECRET ANTHROPIC_API_KEY OPENAI_API_KEY TAVILY_API_KEY; do
  grep -Eq "^${var}=.+" "${SRC}" || { echo "ERROR: ${var} is empty in ${SRC}." >&2; exit 1; }
done
if grep -Eq '^(NODE_ENV|HOST|PORT|DATABASE_PATH|PUBLIC_URL)=' "${SRC}"; then
  echo "ERROR: ${SRC} sets a var the systemd unit owns." >&2; exit 1
fi
remote_sudo "umask 077 && cat > '${ENV_FILE}.new' && chown root:'${SERVICE_USER}' '${ENV_FILE}.new' && chmod 640 '${ENV_FILE}.new' && mv '${ENV_FILE}.new' '${ENV_FILE}'" < "${SRC}"
echo "==> Wrote ${ENV_FILE} on ${DEPLOY_HOST}"
# try-restart restarts only a running unit; a stopped one reads the new file when it next starts.
remote_sudo systemctl try-restart "${SERVICE_NAME}.service"
state="$(remote_sudo systemctl is-active "${SERVICE_NAME}.service" || true)"
if [ "${state}" = active ]; then echo "==> Restarted ${SERVICE_NAME}.service with the new env"; else echo "==> ${SERVICE_NAME}.service is ${state}, so it was not restarted; it reads the new env when it next starts"; fi
