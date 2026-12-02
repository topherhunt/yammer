#!/usr/bin/env bash
# Check and build locally, rsync the built bundle (the working tree, committed or not), back up the database, restart.
. "$(cd "$(dirname "$0")" && pwd)/config.sh"
require_host
REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"

echo "==> Local checks + build"
# The Vosk wake-word model (~40MB, gitignored) ships in the web bundle; a fresh clone has to fetch it first.
VOSK_MODEL="apps/web/public/models/vosk-model-small-en-us.tar.gz"
( cd "${REPO_ROOT}" && { [ -f "${VOSK_MODEL}" ] || bash scripts/fetch-vosk-model.sh; } && pnpm typecheck && pnpm test && pnpm build )
test -f "${REPO_ROOT}/apps/web/dist/models/vosk-model-small-en-us.tar.gz" || { echo "ERROR: the build has no Vosk wake-word model." >&2; exit 1; }

remote_sudo "test -f '${ENV_FILE}'" || { echo "ERROR: ${ENV_FILE} is missing on the host. Run devops/push-env.sh first." >&2; exit 1; }

echo "==> rsync -> ${DEPLOY_HOST}:${APP_DIR}"
if [ "${DEPLOY_USER}" = root ]; then RSYNC_PATH=rsync; else RSYNC_PATH="sudo rsync"; fi
# Allow-list: rsync ignores .gitignore, so .env, data/ etc. must never be reachable by an include. The server bundle
# inlines every dependency, so no node_modules ships.
rsync -az --delete --delay-updates --rsync-path="${RSYNC_PATH}" -e "ssh -p ${SSH_PORT}" \
  --exclude='.DS_Store' \
  --include='/apps/' --include='/apps/server/' \
  --include='/apps/server/dist/***' --include='/apps/server/drizzle/***' \
  --include='/apps/server/scripts/' --include='/apps/server/scripts/backup-db.mjs' \
  --include='/apps/server/scripts/healthcheck-ping.mjs' --include='/apps/server/scripts/read-feedback.mjs' \
  --include='/apps/web/' --include='/apps/web/dist/***' \
  --exclude='*' \
  "${REPO_ROOT}/" "${DEPLOY_USER}@${DEPLOY_HOST}:${APP_DIR}/"

echo "==> Permissions"
remote_sudo "chown -R '${SERVICE_USER}:${SERVICE_USER}' '${APP_DIR}' && find '${APP_DIR}' -type d -exec chmod 755 {} + -o -type f -exec chmod 644 {} +"

echo "==> Backup (migrations run on boot)"
# A oneshot unit, so start returns once the snapshot is written; a failed backup stops the deploy before the restart.
# The very first deploy has no database yet, so there is nothing to back up.
remote_sudo "test ! -f '${DATA_DIR}/app.db' || systemctl start '${SERVICE_NAME}-backup.service'"

echo "==> Restart"
remote_sudo systemctl restart "${SERVICE_NAME}.service"
health_ok=0
for attempt in $(seq 1 20); do
  if health_body="$(curl -fsS --max-time 5 "https://${DOMAIN}/health" 2>/dev/null)"; then
    printf '%s\n' "${health_body}"
    health_ok=1
    break
  fi
  echo "Waiting for public health check (${attempt}/20)..." >&2
  sleep 1
done
if [ "${health_ok}" -ne 1 ]; then
  echo >&2 "ERROR: public health check failed. Inspect: bash devops/status.sh and bash devops/logs.sh"
  exit 1
fi
echo "==> Healthcheck ping (marks the healthchecks.io check up)"
remote_sudo systemctl start "${SERVICE_NAME}-healthcheck.service"
echo "==> Deployed: https://${DOMAIN}/ at $(date "+%Y-%m-%d %H:%M")"
