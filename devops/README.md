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
6. **Secrets.** `cp devops/production.env.example devops/production.env`, fill in every value, then `bash devops/push-env.sh`. `MAILGUN_API_KEY` (a sending key for the `topherhunt.com` Mailgun domain) and `ADMIN_EMAIL` are required: feedback notices are emailed there from `noreply-yammer@topherhunt.com`. `ALLOWED_EMAILS` is an optional sign-in allowlist: when set, any other email gets a 403 at Google sign-in, password sign-up and password log-in; blank lets anyone in. Password sign-up does not verify the email, so the allowlist only really holds for Google sign-in.
7. **Deploy:** `npm run deploy` (runs `bash devops/deploy.sh`).
8. **Alerts (optional).** At healthchecks.io, add a check with a period of 1 day and a grace time of 2 hours, then put its ping URL in `HEALTHCHECK_URL` in `devops/production.env` and run `bash devops/push-env.sh`. A timer pings it daily at 09:00 UTC (and each deploy pings it) when `https://<DOMAIN>/health` answers, or pings `/fail` when it doesn't. The app pings `/fail` on any server error (a failed admin email included), with the error in the ping body. Feedback is not a ping: it emails `ADMIN_EMAIL` with only the report's id (read it with `npm run feedback`). Errors and feedback also log at warning or above, so `bash devops/logs.sh -p warning --since today` shows them. healthchecks.io emails when the check goes down, and again when no ping arrives for a day plus grace.

## Everyday

| Command | What it does |
| --- | --- |
| `npm run deploy` (`bash devops/deploy.sh`) | Fetch the Vosk wake-word model if missing; typecheck, test and build locally; rsync the working tree's build (committed or not); back up the database; restart; wait for `https://<DOMAIN>/health`; ping the healthcheck |
| `bash devops/push-env.sh` | Replace `/etc/yammer.env` from `devops/production.env` and restart |
| `bash devops/restart.sh` | Restart without deploying |
| `bash devops/logs.sh` | Follow the journal; pass journalctl args to print once instead, e.g. `--since "1 hour ago"` |
| `npm run feedback` (`bash devops/feedback.sh`) | List the 20 newest feedback reports, read-only; `npm run feedback -- <id>` prints one with its session log |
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

- **Backups stay on the box.** Nothing copies them off racknerd1 yet.
- **No rate limit** (plan.md §16, deploy-hardening). Each account has a $5.00/day spend cap, but with `ALLOWED_EMAILS` blank every new Google account or password sign-up gets its own, and password log-in has no attempt throttle.
