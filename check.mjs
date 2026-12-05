import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PAUSED_PAGE = /site was paused|deployment is temporarily paused|site not available|usage limits/i;

export function monitorOrigin(value = "https://ootarestaurant.de") {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Monitor URL must be an HTTPS origin without credentials, path or query.");
  }
  return url.origin;
}

export function tomorrowInBerlin(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Berlin", year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(now);
  const part = (name) => parts.find((item) => item.type === name).value;
  const day = new Date(`${part("year")}-${part("month")}-${part("day")}T12:00:00Z`);
  day.setUTCDate(day.getUTCDate() + 1);
  return day.toISOString().slice(0, 10);
}

export function validatePage(body, contentType) {
  if (!contentType.includes("text/html")) return "Expected an HTML page.";
  if (PAUSED_PAGE.test(body)) return "Hosting suspension page detected.";
  if (!/<title[^>]*>[^<]*oota/i.test(body) || !/<main(?:\s|>)/i.test(body)) {
    return "Expected Oota page content is missing.";
  }
  return null;
}

export function validateAvailability(body, contentType) {
  if (!contentType.includes("application/json")) return "Expected availability JSON.";
  let value;
  try { value = JSON.parse(body); } catch { return "Availability JSON is invalid."; }
  if (!value || !Array.isArray(value.slots) || !Array.isArray(value.blocks)) return "Availability response has an unexpected shape.";
  if (!value.slots.every((slot) => slot && /^\d{2}:\d{2}$/.test(slot.time) && typeof slot.available === "boolean" && Number.isFinite(slot.remaining) && slot.remaining >= 0 && typeof slot.blocked === "boolean")) {
    return "Availability slots have an unexpected shape.";
  }
  // An empty/fully booked/closed day is valid; this monitor never submits a booking.
  return null;
}

async function boundedBody(response) {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_BODY_BYTES) throw new Error("Response exceeds monitor size limit.");
      chunks.push(value);
    }
  } finally { await reader.cancel().catch(() => {}); }
  return Buffer.concat(chunks).toString("utf8");
}

export async function checkEndpoint({ name, path, validate }, origin, dependencies = {}) {
  const fetchFn = dependencies.fetchFn ?? fetch;
  const wait = dependencies.wait ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const timeoutMs = dependencies.timeoutMs ?? 15000;
  let result;
  for (let attempt = 1; attempt <= 2; attempt++) {
    const started = Date.now();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);
    try {
      // Redirects are rejected: a login page, alternate host or provider fallback
      // must not accidentally turn a failed primary site into a green check.
      const response = await fetchFn(new URL(path, origin), {
        method: "GET", redirect: "manual", signal: controller.signal,
        headers: { "User-Agent": "Oota-Uptime/1.0 (+https://github.com/ayadimh/oota-uptime)", Accept: path.startsWith("/api/") ? "application/json" : "text/html" },
      });
      let error = response.status === 200 ? null : `HTTP ${response.status}`;
      if (!error) error = validate(await boundedBody(response), response.headers.get("content-type") ?? "");
      else await response.body?.cancel().catch(() => {});
      result = { name, path, ok: !error, status: response.status, attempts: attempt, elapsedMs: Date.now() - started, error };
      if (result.ok) return result;
    } catch (error) {
      // Never print response bodies, redirect URLs, query contents or raw errors.
      result = { name, path, ok: false, status: null, attempts: attempt, elapsedMs: Date.now() - started,
        error: controller.signal.aborted ? "Request timed out." : error.message === "Response exceeds monitor size limit." ? error.message : "Network/TLS request failed." };
    } finally { clearTimeout(timeout); }
    if (attempt === 1) await wait(5000);
  }
  return result;
}

export async function runMonitor({ origin = "https://ootarestaurant.de", now = new Date(), ...dependencies } = {}) {
  origin = monitorOrigin(origin);
  const home = await checkEndpoint({ name: "Home page", path: "/", validate: validatePage }, origin, dependencies);
  const checks = [home];
  if (home.ok) {
    checks.push(...await Promise.all([
      checkEndpoint({ name: "Menu page", path: "/menu", validate: validatePage }, origin, dependencies),
      checkEndpoint({ name: "Reservation availability", path: `/api/reservation/availability?date=${tomorrowInBerlin(now)}`, validate: validateAvailability }, origin, dependencies),
    ]));
  }
  return { checkedAt: now.toISOString(), origin, ok: checks.every((check) => check.ok), checks,
    skipped: home.ok ? [] : ["Menu page", "Reservation availability"] };
}

export function formatReport(report) {
  const lines = ["# Oota website availability", "", `Checked: ${report.checkedAt}`, `Site: ${report.origin}`, "",
    `Result: **${report.ok ? "PASS" : "FAIL"}**`, "", "| Check | Result | HTTP | Attempts |", "| --- | --- | --- | --- |"];
  for (const item of report.checks) lines.push(`| ${item.name} | ${item.ok ? "PASS" : item.error} | ${item.status ?? "—"} | ${item.attempts} |`);
  for (const name of report.skipped) lines.push(`| ${name} | Skipped because the home page failed | — | — |`);
  lines.push("", "These are read-only page and availability checks. They do not prove that email delivery, customer sign-in, checkout or reservation submission works. No reservation, email, DNS or hosting changes are made.", "");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await runMonitor({ origin: process.env.OOTA_MONITOR_URL });
    const output = formatReport(report);
    console.log(output);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, output);
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    console.error("Monitor configuration failed. Check OOTA_MONITOR_URL; use an HTTPS origin only.");
    process.exitCode = 2;
  }
}
