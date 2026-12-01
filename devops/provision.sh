#!/usr/bin/env bash
# Provision Yammer's tenant only: user, dirs, systemd units, Caddy site, registry entry. Idempotent.
# The shared host setup (Caddy importing /etc/caddy/sites/*.caddy, the registry, Node 26 at NODE_BIN) already exists on racknerd1.
. "$(cd "$(dirname "$0")" && pwd)/config.sh"
require_host
echo "==> Provisioning ${SERVICE_NAME}: ${DOMAIN} -> 127.0.0.1:${APP_PORT}, ${REMOTE_DIR}, ${NODE_BIN}"
remote_sudo "env SERVICE_NAME='${SERVICE_NAME}' SERVICE_USER='${SERVICE_USER}' DOMAIN='${DOMAIN}' APP_PORT='${APP_PORT}' REMOTE_DIR='${REMOTE_DIR}' REGISTRY_DIR='${REGISTRY_DIR}' APP_DIR='${APP_DIR}' DATA_DIR='${DATA_DIR}' BACKUP_DIR='${BACKUP_DIR}' BACKUP_KEEP='${BACKUP_KEEP}' ENV_FILE='${ENV_FILE}' NODE_BIN='${NODE_BIN}' NODE_MAJOR_REQUIRED='${NODE_MAJOR_REQUIRED}' bash -s" <<'REMOTE'
set -euo pipefail
if [ -d "${REGISTRY_DIR}" ]; then
  for f in "${REGISTRY_DIR}"/*.app; do
    [ -e "$f" ] || continue
    other_name="$(sed -n 's/^SERVICE_NAME=//p' "$f")"
    other_domain="$(sed -n 's/^DOMAIN=//p' "$f")"
    other_port="$(sed -n 's/^APP_PORT=//p' "$f")"
    if [ "${other_domain}" = "${DOMAIN}" ] && [ "${other_name}" != "${SERVICE_NAME}" ]; then
      echo "ERROR: domain ${DOMAIN} is already registered by ${other_name}." >&2; exit 1
    fi
    if [ "${other_port}" = "${APP_PORT}" ] && [ "${other_name}" != "${SERVICE_NAME}" ]; then
      echo "ERROR: port ${APP_PORT} is already registered by ${other_name}." >&2; exit 1
    fi
  done
fi

if ! "${NODE_BIN}" -v 2>/dev/null | grep -q "^v${NODE_MAJOR_REQUIRED}\."; then
  echo "ERROR: ${NODE_BIN} is missing or not Node ${NODE_MAJOR_REQUIRED}. Ditto's devops/provision.sh installs it; or set NODE_BIN in devops/deploy.env." >&2; exit 1
fi
echo "Node: $("${NODE_BIN}" -v)"

if ! id -u "${SERVICE_USER}" >/dev/null 2>&1; then
  adduser --system --group --home "${REMOTE_DIR}" --no-create-home --shell /usr/sbin/nologin "${SERVICE_USER}"
fi
install -d -m 755 "${REMOTE_DIR}"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 755 "${APP_DIR}"
install -d -o "${SERVICE_USER}" -g "${SERVICE_USER}" -m 750 "${DATA_DIR}" "${BACKUP_DIR}"
install -d -m 755 "${REGISTRY_DIR}" /etc/caddy/sites

cat > "/etc/systemd/system/${SERVICE_NAME}.service" <<UNIT
[Unit]
Description=${SERVICE_NAME} (Yammer voice editor: API, SPA and STT WebSocket)
After=network.target

[Service]
Type=simple
User=${SERVICE_USER}
Group=${SERVICE_USER}
WorkingDirectory=${APP_DIR}
# Required: the unit refuses to start until push-env.sh has written it.
EnvironmentFile=${ENV_FILE}
Environment=NODE_ENV=production
Environment=HOST=127.0.0.1
Environment=PORT=${APP_PORT}
Environment=DATABASE_PATH=${DATA_DIR}/app.db
Environment=PUBLIC_URL=https://${DOMAIN}
# A self-contained bundle (pnpm build): no node_modules on the host.
ExecStart=${NODE_BIN} apps/server/dist/index.mjs
Restart=on-failure
RestartSec=2
NoNewPrivileges=true
PrivateTmp=true
ProtectSystem=full
ProtectHome=true
ProtectKernelTunables=true
ProtectKernelModules=true
ProtectControlGroups=true
RestrictSUIDSGID=true
MemoryMax=512M

[Install]
WantedBy=multi-user.target
UNIT

cat > "/etc/systemd/system/${SERVICE_NAME}-backup.service" <<UNIT
[Unit]
Description=${SERVICE_NAME} SQLite backup

[Service]
Type=oneshot
User=${SERVICE_USER}
Group=${SERVICE_USER}
ExecStart=${NODE_BIN} ${APP_DIR}/apps/server/scripts/backup-db.mjs ${DATA_DIR}/app.db ${BACKUP_DIR} ${BACKUP_KEEP}
UNIT
cat > "/etc/systemd/system/${SERVICE_NAME}-backup.timer" <<UNIT
[Unit]
Description=Nightly ${SERVICE_NAME} SQLite backup

[Timer]
OnCalendar=*-*-* 03:30:00
RandomizedDelaySec=30m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
cat > "/etc/systemd/system/${SERVICE_NAME}-healthcheck.service" <<UNIT
[Unit]
Description=${SERVICE_NAME} daily healthchecks.io ping

[Service]
Type=oneshot
User=${SERVICE_USER}
Group=${SERVICE_USER}
# HEALTHCHECK_URL comes from here; blank or missing, the script does nothing.
EnvironmentFile=${ENV_FILE}
ExecStart=${NODE_BIN} ${APP_DIR}/apps/server/scripts/healthcheck-ping.mjs https://${DOMAIN}/health
UNIT
cat > "/etc/systemd/system/${SERVICE_NAME}-healthcheck.timer" <<UNIT
[Unit]
Description=Daily ${SERVICE_NAME} healthchecks.io ping

[Timer]
OnCalendar=*-*-* 09:00:00
RandomizedDelaySec=10m
Persistent=true

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable "${SERVICE_NAME}.service"
systemctl enable --now "${SERVICE_NAME}-backup.timer" "${SERVICE_NAME}-healthcheck.timer"

cat > "/etc/caddy/sites/${SERVICE_NAME}.caddy" <<CADDY
# ${SERVICE_NAME}: one Node process serves the SPA, API and the /api/stt WebSocket (Caddy proxies upgrades as-is).
${DOMAIN} {
	encode zstd gzip
	# Hold requests while the app restarts instead of returning 502.
	reverse_proxy 127.0.0.1:${APP_PORT} {
		lb_try_duration 30s
		lb_try_interval 250ms
	}
}
CADDY
cat > "${REGISTRY_DIR}/${SERVICE_NAME}.app" <<MANIFEST
# ${SERVICE_NAME} -- registered by provision.sh. Discover all apps with: cat /srv/registry/*.app
SERVICE_NAME=${SERVICE_NAME}
DOMAIN=${DOMAIN}
APP_PORT=${APP_PORT}
SERVICE_USER=${SERVICE_USER}
REMOTE_DIR=${REMOTE_DIR}
UNIT=${SERVICE_NAME}.service
CADDY_SITE=/etc/caddy/sites/${SERVICE_NAME}.caddy
ENV_FILE=${ENV_FILE}
DATABASE=${DATA_DIR}/app.db
BACKUPS=${BACKUP_DIR} (${SERVICE_NAME}-backup.timer, nightly)
NODE=${NODE_BIN}
PROVISIONED=$(date -u +%Y-%m-%dT%H:%M:%SZ)
MANIFEST
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
systemctl reload caddy
echo "==> Provisioned. Next: devops/push-env.sh, then devops/deploy.sh"
REMOTE
