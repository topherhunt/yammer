// Usage: node healthcheck-ping.mjs <health URL>
// Pings the HEALTHCHECK_URL healthchecks.io check up when <health URL> answers, or /fail with why when it doesn't.
// Run daily by the healthcheck timer and after each deploy (devops/provision.sh, devops/deploy.sh). Blank: does nothing.
const [healthUrl] = process.argv.slice(2);
if (!healthUrl) throw new Error("Usage: node healthcheck-ping.mjs <health URL>");
const pingUrl = (process.env.HEALTHCHECK_URL ?? "").replace(/\/+$/, "");
if (!pingUrl) {
  console.log("HEALTHCHECK_URL is not set; nothing to ping.");
  process.exit(0);
}

let failure = null;
try {
  const res = await fetch(healthUrl, { signal: AbortSignal.timeout(30_000) });
  if (!res.ok) failure = `${healthUrl} answered HTTP ${res.status}`;
} catch (err) {
  failure = `${healthUrl} did not answer: ${err}`;
}

const ping = await fetch(failure ? `${pingUrl}/fail` : pingUrl, {
  method: "POST",
  body: failure ?? `${healthUrl} is up`,
  signal: AbortSignal.timeout(10_000),
});
if (!ping.ok) throw new Error(`The healthchecks.io ping answered HTTP ${ping.status}`);
if (failure) throw new Error(failure);
console.log(`${healthUrl} is up; pinged the healthcheck.`);
