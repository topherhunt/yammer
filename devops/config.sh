#!/usr/bin/env bash
# Shared configuration for Yammer's VPS scripts. Values come from devops/deploy.env (gitignored) or the environment.
set -euo pipefail
_config_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
if [ -f "${_config_dir}/deploy.env" ]; then . "${_config_dir}/deploy.env"; fi

DEPLOY_HOST="${DEPLOY_HOST:-}"
DEPLOY_USER="${DEPLOY_USER:-root}"
SSH_PORT="${SSH_PORT:-22}"
SERVICE_NAME="${SERVICE_NAME:-yammer}"
SERVICE_USER="${SERVICE_USER:-yammer}"
DOMAIN="${DOMAIN:-yammer.topherhunt.com}"
APP_PORT="${APP_PORT:-3141}"
REMOTE_DIR="${REMOTE_DIR:-/srv/${SERVICE_NAME}}"
REGISTRY_DIR="${REGISTRY_DIR:-/srv/registry}"
# Code is replaced on every deploy; data/ (SQLite) and backups/ are never touched by rsync.
APP_DIR="${REMOTE_DIR}/app"
DATA_DIR="${REMOTE_DIR}/data"
BACKUP_DIR="${REMOTE_DIR}/backups"
BACKUP_KEEP="${BACKUP_KEEP:-14}"
# Secrets (API keys, Google OAuth, SESSION_SECRET, ALLOWED_EMAILS) live only here on the host; push-env.sh writes it.
ENV_FILE="/etc/${SERVICE_NAME}.env"
# Yammer needs Node >= 24 for node:sqlite, but the shared host's /usr/bin/node is 22 and serves other tenants. Ditto's
# provision.sh installs Node 26 here; Yammer only uses it.
NODE_MAJOR_REQUIRED="${NODE_MAJOR_REQUIRED:-26}"
NODE_BIN="${NODE_BIN:-/opt/node26/bin/node}"

require_host() {
  if [ -z "${DEPLOY_HOST}" ]; then echo "ERROR: DEPLOY_HOST is not set." >&2; exit 1; fi
}
remote() { ssh -p "${SSH_PORT}" "${DEPLOY_USER}@${DEPLOY_HOST}" "$@"; }
remote_sudo() {
  if [ "${DEPLOY_USER}" = root ]; then ssh -p "${SSH_PORT}" "${DEPLOY_USER}@${DEPLOY_HOST}" "$@";
  else ssh -p "${SSH_PORT}" "${DEPLOY_USER}@${DEPLOY_HOST}" "sudo $*"; fi
}
