// Server errors and feedback reports, logged and (when HEALTHCHECK_URL is set) POSTed to that healthchecks.io
// check's /fail URL, which marks it down and emails. The daily "up" ping is the healthcheck timer's job
// (devops/provision.sh), not the app's.

let failUrl: string | undefined;

/** Turn alerting on with a healthchecks.io ping URL, or off with undefined/blank. */
export function configureAlerts(healthcheckUrl: string | undefined): void {
  failUrl = healthcheckUrl ? `${healthcheckUrl.replace(/\/+$/, "")}/fail` : undefined;
}

// journald files every line a service prints at "info" unless it starts with a syslog
// level like "<3>", so `journalctl -p warning` would miss these without it. systemd
// sets JOURNAL_STREAM for a service whose output goes to the journal.
const level = (prefix: string): string => (process.env.JOURNAL_STREAM ? prefix : "");

/** Log `err` and send the fail ping. Never rejects: a ping that fails is logged, since it can't alert about itself. */
export async function reportError(where: string, err: unknown): Promise<void> {
  // eslint-disable-next-line no-console
  console.error(`${level("<3>")}${where}:`, err);
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  await pingFail(`${where}: ${detail}`);
}

/** Log a warning that feedback arrived and send the fail ping, so the developer goes to read it. Only the id
 * leaves the server: the words stay in the database. Never rejects. */
export async function reportFeedback(id: string): Promise<void> {
  const line = `Feedback received: ${id}. Read it with npm run feedback.`;
  // eslint-disable-next-line no-console
  console.warn(`${level("<4>")}${line}`);
  await pingFail(line);
}

async function pingFail(body: string): Promise<void> {
  if (!failUrl) return;
  try {
    // healthchecks.io keeps up to 100KB of a ping body and shows it in the alert.
    const res = await fetch(failUrl, {
      method: "POST",
      body: body.slice(0, 10_000),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (pingErr) {
    // eslint-disable-next-line no-console
    console.error(`${level("<3>")}Healthcheck fail ping failed:`, pingErr);
  }
}
