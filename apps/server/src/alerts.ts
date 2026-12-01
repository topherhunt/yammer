// Server errors, logged and (when HEALTHCHECK_URL is set) POSTed to that healthchecks.io check's /fail URL, which
// marks it down and emails. The daily "up" ping is the healthcheck timer's job (devops/provision.sh), not the app's.

let failUrl: string | undefined;

/** Turn alerting on with a healthchecks.io ping URL, or off with undefined/blank. */
export function configureAlerts(healthcheckUrl: string | undefined): void {
  failUrl = healthcheckUrl ? `${healthcheckUrl.replace(/\/+$/, "")}/fail` : undefined;
}

/** Log `err` and send the fail ping. Never rejects: a ping that fails is logged, since it can't alert about itself. */
export async function reportError(where: string, err: unknown): Promise<void> {
  // eslint-disable-next-line no-console
  console.error(`${where}:`, err);
  if (!failUrl) return;
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  try {
    // healthchecks.io keeps up to 100KB of a ping body and shows it in the alert.
    const res = await fetch(failUrl, {
      method: "POST",
      body: `${where}: ${detail}`.slice(0, 10_000),
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (pingErr) {
    // eslint-disable-next-line no-console
    console.error("Healthcheck fail ping failed:", pingErr);
  }
}
