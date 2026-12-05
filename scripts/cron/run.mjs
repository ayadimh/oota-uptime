import { pathToFileURL } from "node:url";

export const scheduledJobs = Object.freeze({
  "0 8 * * *": "briefing",
  "0 9 * * *": "reminder",
  "0 11 * * *": "feedback",
  "0 20 * * *": "digest",
});
export const warmupTimeoutMs = 30_000;
export const warmupRetryDelayMs = 30_000;
export const executionTimeoutMs = 70_000;
const MAX_BODY_BYTES = 64 * 1024;

export function cronOrigin(value) {
  const url = new URL(value);
  const expectedHost = url.hostname === "ootarestaurant.de" ||
    /^oota-regensburg(?:-[a-z0-9]+)?\.onrender\.com$/.test(url.hostname);
  if (!expectedHost || url.protocol !== "https:" || url.port || url.username ||
      url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Invalid cron origin");
  }
  return url.origin;
}

function result(job, status, reason, httpStatus) {
  return {
    event: "oota_external_cron", job, status, reason,
    ...(Number.isInteger(httpStatus) ? { httpStatus } : {}),
  };
}

async function boundedJson(response) {
  if (!response.headers.get("content-type")?.includes("application/json")) {
    await response.body?.cancel().catch(() => {});
    return null;
  }
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) return null;
      chunks.push(value);
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function requestJson(url, { fetchFn, timeoutMs, headers = {} }) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchFn(url, {
      method: "GET", redirect: "manual", cache: "no-store",
      headers: { Accept: "application/json", ...headers }, signal: controller.signal,
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => {});
      return { httpStatus: response.status, body: null };
    }
    return { httpStatus: response.status, body: await boundedJson(response) };
  } catch {
    // Raw errors, URLs, response bodies and bearer credentials never leave here.
    return { httpStatus: null, body: null };
  } finally {
    clearTimeout(timer);
  }
}

export function validCronResult(job, body) {
  const batch = job === "reminder" || job === "feedback";
  const validSent = batch
    ? Number.isSafeInteger(body?.sent) && body.sent >= 0
    : body?.sent === true;
  return validSent && (body.failed === undefined ||
    (Number.isSafeInteger(body.failed) && body.failed >= 0));
}

export async function runScheduledJob({
  env = process.env,
  now = new Date(),
  fetchFn = fetch,
  wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  warmupDeadlineMs = warmupTimeoutMs,
  executionDeadlineMs = executionTimeoutMs,
} = {}) {
  const preflight = env.OOTA_CRON_MODE === "preflight" && env.GITHUB_EVENT_NAME === "workflow_dispatch";
  // Both attestations are required for scheduled mail. Manual preflight is
  // always read-only and can test readiness while mail remains disabled.
  if (!preflight && (env.OOTA_EXTERNAL_CRON_ENABLED !== "true" || env.OOTA_PREVIOUS_CRON_DISABLED !== "true")) {
    return result(null, "disabled", "explicit_activation_and_previous_scheduler_shutdown_required");
  }
  if (env.GITHUB_REPOSITORY !== "ayadimh/oota-uptime" || env.GITHUB_REF !== "refs/heads/main") {
    return result(null, "blocked", "not_approved_repository_and_branch");
  }
  // GitHub's Re-run button could duplicate mail even after a timeout or partial send.
  if (env.GITHUB_RUN_ATTEMPT !== "1") {
    return result(null, "blocked", "manual_rerun_refused_review_delivery_first");
  }

  const scheduled = env.OOTA_CRON_MODE === "scheduled" && env.GITHUB_EVENT_NAME === "schedule";
  const job = scheduled && Object.hasOwn(scheduledJobs, env.OOTA_CRON_SCHEDULE)
    ? scheduledJobs[env.OOTA_CRON_SCHEDULE] : null;
  if (!preflight && !job) return result(null, "blocked", "unsupported_trigger_or_job");
  if (job) {
    const expectedHour = Number(env.OOTA_CRON_SCHEDULE.split(" ")[1]);
    // Do not turn a severely delayed old event into a different day's email batch.
    if (now.getUTCHours() !== expectedHour || now.getUTCMinutes() >= 45) {
      return result(job, "blocked", "outside_scheduled_utc_window_review_missed_run");
    }
  }

  let origin;
  try { origin = cronOrigin(env.OOTA_CRON_ORIGIN); }
  catch { return result(job, "blocked", "invalid_origin"); }
  if (job && (typeof env.CRON_SECRET !== "string" || !env.CRON_SECRET.trim() ||
      /[\r\n]/.test(env.CRON_SECRET) || env.CRON_SECRET !== env.CRON_SECRET.trim())) {
    return result(job, "blocked", "missing_or_invalid_cron_secret");
  }

  let warmed = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    // Public, read-only dynamic endpoint. Never warm up by calling an email job.
    // getRestaurant can fall back to defaults: this checks app readiness, not DB health.
    const response = await requestJson(new URL("/api/restaurant-profile", origin), {
      fetchFn, timeoutMs: warmupDeadlineMs,
    });
    if (response.httpStatus === 200 && typeof response.body?.restaurant?.name === "string" &&
        response.body.restaurant.name.includes("Oota")) {
      warmed = true;
      break;
    }
    if (attempt < 3) await wait(warmupRetryDelayMs);
  }
  if (!warmed) return result(job, "failed", "readonly_warmup_failed_cron_not_called");
  if (preflight) return result(null, "preflight_passed", "readonly_warmup_only_no_email_or_auth_check");

  // Exactly one attempt in this execution. A failure is not safe to auto-retry.
  const response = await requestJson(new URL(`/api/cron/${job}`, origin), {
    fetchFn, timeoutMs: executionDeadlineMs,
    headers: { Authorization: `Bearer ${env.CRON_SECRET}` },
  });
  if (response.httpStatus === null) return result(job, "unknown", "delivery_not_confirmed_no_retry");
  if (response.httpStatus !== 200) {
    return result(job, "failed", "cron_http_failure_no_retry", response.httpStatus);
  }
  if (!validCronResult(job, response.body)) {
    return result(job, "unknown", "invalid_cron_result_no_retry", response.httpStatus);
  }
  if (response.body.failed > 0) return result(job, "partial", "failed_sends_reported_no_retry", response.httpStatus);
  return result(job, "completed", "handler_reported_success_inbox_delivery_unverified", response.httpStatus);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await runScheduledJob();
    console.log(JSON.stringify(report));
    process.exitCode = ["completed", "preflight_passed", "disabled"].includes(report.status) ? 0 : 1;
  } catch {
    console.error(JSON.stringify(result(null, "unknown", "execution_interrupted_review_before_retry")));
    process.exitCode = 1;
  }
}
