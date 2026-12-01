# Deploying Yammer to racknerd1

Yammer runs on the shared racknerd1 VPS the same way Ditto does: its own system user, a systemd unit, a Caddy site file, and an entry in `/srv/registry`. One Node process serves the web app, the API and the `/api/stt` WebSocket on `127.0.0.1:${APP_PORT}`; Caddy terminates TLS and proxies to it.

`pnpm build` bundles the server and every dependency into `apps/server/dist/index.mjs`, so the host needs no `node_modules`, pnpm or npm. A deploy ships only that bundle, the SQL migrations, the web build and the backup script. The host runs it with Ditto's Node 26 at `/opt/node26/bin/node` (the system `/usr/bin/node` is 22, which lacks `node:sqlite`).

Run every script with `bash devops/<script>.sh` from the repo root. Settings default to `devops/config.sh`; override any of them in `devops/deploy.env`.

## First-time setup

1. **Pick a port and check the domain.** `ssh racknerd1 'cat /srv/registry/*.app'` lists every app's port and domain. The default is port 3141 on `yammer.topherhunt.com`; if either is taken, change it in `devops/deploy.env`.
2. **Deploy settings.** `cp devops/deploy.env.example devops/deploy.env` and edit it.
3. **DNS.** Add an A record for the domain pointing at `107.172.63.9`. Caddy fetches the TLS certificate on the first request once DNS resolves.
4. **Google OAuth.** In the Google Cloud console, add `https://<DOMAIN>/auth/google/callback` as an Authorized redirect URI on the OAuth client (the dev client works; it keeps its localhost URI alongside).
5. **Provision** (idempotent; safe to rerun after changing config): `bash devops/provision.sh`. It refuses a port or domain another app has registered, and stops if `/opt/node26` is missing.
6. **Secrets.** `cp devops/production.env.example devops/production.env`, fill in every value, then `bash devops/push-env.sh`. `ALLOWED_EMAILS` is an optional sign-in allowlist: when set, any other Google account gets a 403; blank lets any Google account in.
7. **Deploy:** `bash devops/deploy.sh`.

## Everyday

| Command | What it does |
| --- | --- |
| `bash devops/deploy.sh` | Typecheck, test and build locally; rsync the working tree's build (committed or not); back up the database; restart; wait for `https://<DOMAIN>/health` |
| `bash devops/push-env.sh` | Replace `/etc/yammer.env` from `devops/production.env` and restart |
| `bash devops/restart.sh` | Restart without deploying |
| `bash devops/logs.sh` | Follow the journal; pass journalctl args to print once instead, e.g. `--since "1 hour ago"` |
| `bash devops/status.sh` | Service, socket, local and public health, recent errors, backups, host resources |

## On the host

| Path | Contents |
| --- | --- |
| `/srv/yammer/app` | The deployed build, replaced by each deploy |
| `/srv/yammer/data/app.db` | The SQLite database; migrations apply at startup |
| `/srv/yammer/backups` | `VACUUM INTO` snapshots: nightly (`yammer-backup.timer`) and before each deploy's restart; the newest 14 are kept |
| `/etc/yammer.env` | Secrets; `NODE_ENV`, `HOST`, `PORT`, `DATABASE_PATH` and `PUBLIC_URL` come from the unit instead |
| `/etc/caddy/sites/yammer.caddy` | The Caddy site |
| `/srv/registry/yammer.app` | The registry entry |

To restore a backup: stop the service, copy the snapshot over `/srv/yammer/data/app.db` (removing any `app.db-wal`/`app.db-shm`), `chown yammer:yammer` it, and start the service.

## Not yet done

- **Wake word:** the Vosk model (`apps/web/dist/models/`, ~40MB) isn't deployed, so after a spoken "stop listening" a click resumes, not "Yammer, wake up". To ship it, drop the `--exclude='/apps/web/dist/models/'` line from `deploy.sh`.
- **Backups stay on the box.** Nothing copies them off racknerd1 yet.
- **No WebSocket Origin check or rate limit** (plan.md §16, deploy-hardening). Each account has a $1.00/day spend cap, but with `ALLOWED_EMAILS` blank every new Google account gets its own.
