// Server errors are logged and (when HEALTHCHECK_URL is set) POSTed to that healthchecks.io check's /fail URL,
// which marks it down and emails. The daily "up" ping is the healthcheck timer's job (devops/provision.sh), not
// the app's. Admin notices (feedback, and later sign-up requests) are logged and emailed to ADMIN_EMAIL via
// Mailgun; a failed send is reported as a server error.

import { debugLog } from "./debug";

let failUrl: string | undefined;
let adminMail: { apiKey: string; to: string } | undefined;

// topherhunt.com is a Mailgun domain on the US region (its MX is mxa.mailgun.org, not mxa.eu.mailgun.org).
const MAILGUN_MESSAGES_URL = "https://api.mailgun.net/v3/topherhunt.com/messages";
const ADMIN_EMAIL_FROM = "Yammer <noreply-yammer@topherhunt.com>";

/** Turn alerting on with a healthchecks.io ping URL, or off with undefined/blank. */
export function configureAlerts(healthcheckUrl: string | undefined): void {
  failUrl = healthcheckUrl ? `${healthcheckUrl.replace(/\/+$/, "")}/fail` : undefined;
}

// journald files every line a service prints at "info" unless it starts with a syslog
// level like "<3>", so `journalctl -p warning` would miss these without it. systemd
// sets JOURNAL_STREAM for a service whose output goes to the journal.
const level = (prefix: string): string => (process.env.JOURNAL_STREAM ? prefix : "");

/** Email admin notices through Mailgun, or with neither value set (dev, tests) only log them. Production
 * requires both (index.ts); one without the other is a misconfiguration and throws. */
export function configureAdminEmail(mailgunApiKey: string | undefined, adminEmail: string | undefined): void {
  if (!mailgunApiKey !== !adminEmail) throw new Error("Set both MAILGUN_API_KEY and ADMIN_EMAIL, or neither");
  adminMail = mailgunApiKey && adminEmail ? { apiKey: mailgunApiKey, to: adminEmail } : undefined;
}

/** Log `err` and send the fail ping. Never rejects: a ping that fails is logged, since it can't alert about itself. */
export async function reportError(where: string, err: unknown): Promise<void> {
  // eslint-disable-next-line no-console
  console.error(`${level("<3>")}${where}:`, err);
  const detail = err instanceof Error ? (err.stack ?? err.message) : String(err);
  await pingFail(`${where}: ${detail}`);
}

/** Log a warning that feedback arrived and email the admin, so the developer goes to read it. Only the id
 * leaves the server: the words stay in the database. Never rejects. */
export async function reportFeedback(id: string): Promise<void> {
  const line = `Feedback received: ${id}. Read it with npm run feedback.`;
  // eslint-disable-next-line no-console
  console.warn(`${level("<4>")}${line}`);
  await emailAdmin("Yammer feedback received", line);
}

/** Email ADMIN_EMAIL, or only debug-log the email when admin email is off. Never rejects: a send that fails
 * goes to reportError. */
export async function emailAdmin(subject: string, text: string): Promise<void> {
  if (!adminMail) {
    debugLog("admin-email", { subject, text });
    return;
  }
  try {
    const res = await fetch(MAILGUN_MESSAGES_URL, {
      method: "POST",
      headers: { Authorization: `Basic ${Buffer.from(`api:${adminMail.apiKey}`).toString("base64")}` },
      body: new URLSearchParams({ from: ADMIN_EMAIL_FROM, to: adminMail.to, subject, text }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`Mailgun HTTP ${res.status}: ${(await res.text()).slice(0, 500)}`);
  } catch (err) {
    await reportError(`Admin email "${subject}" failed`, err);
  }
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
