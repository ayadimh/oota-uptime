import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MAX_BODY_BYTES = 2 * 1024 * 1024;
const PAUSED_PAGE = /site was paused|deployment is temporarily paused|site not available|usage limits/i;

function htmlAttribute(attributes, name) {
  for (const match of attributes.matchAll(/(?:^|\s)([^\s=]+)\s*=\s*(["'])(.*?)\2/gs)) {
    if (match[1].toLowerCase() === name) return match[3];
  }
  return null;
}

function hasRestaurantIdentity(value) {
  if (Array.isArray(value)) return value.some(hasRestaurantIdentity);
  if (!value || typeof value !== "object") return false;
  const types = Array.isArray(value["@type"]) ? value["@type"] : [value["@type"]];
  return (types.includes("Restaurant") && value.name === "Oota South Indian Restaurant"
    && ["https://ootarestaurant.de", "https://ootarestaurant.de/"].includes(value.url))
    || (Array.isArray(value["@graph"]) && value["@graph"].some(hasRestaurantIdentity));
}

export function monitorOrigin(value = "https://ootarestaurant.de") {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
    throw new Error("Monitor URL must be an HTTPS origin without credentials, path or query.");
  }
  return url.origin;
}

export function monitorProvider(value = "standard") {
  if (value !== "standard" && value !== "render") throw new Error("Unsupported monitor provider.");
  return value;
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
  // SEO titles need not contain the brand. Require the actual public site's
  // independent brand and Restaurant schema markers, not an arbitrary 200 page.
  const markup = body.replace(/<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, "");
  const title = markup.match(/<title\b[^>]*>([^<]+)<\/title\s*>/i)?.[1]?.trim();
  const hasBrand = /(?:^|\W)Oota Regensburg(?:$|\W)/i.test(title ?? "") || [...markup.matchAll(/<meta\b([^>]*)>/gi)].some((match) =>
    htmlAttribute(match[1], "property") === "og:site_name"
    && htmlAttribute(match[1], "content") === "Oota Regensburg");
  const hasIdentity = [...body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi)].some((match) => {
    if (htmlAttribute(match[1], "type") !== "application/ld+json") return false;
    try { return hasRestaurantIdentity(JSON.parse(match[2])); } catch { return false; }
  });
  const hasPasswordInput = [...markup.matchAll(/<input\b([^>]*)>/gi)].some((match) =>
    htmlAttribute(match[1], "type")?.toLowerCase() === "password");
  if (!title || /\blog\s*in\b|\bsign\s*in\b|\banmelden\b|\banmeldung\b|\badmin\b/i.test(title)
    || hasPasswordInput || !/<main(?:\s|>)/i.test(markup) || !hasBrand || !hasIdentity) {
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
  const maxAttempts = dependencies.maxAttempts ?? 2;
  const nowMs = dependencies.nowMs ?? Date.now;
  const deadline = dependencies.totalTimeoutMs === undefined ? Infinity : nowMs() + dependencies.totalTimeoutMs;
  let result;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const remaining = deadline - nowMs();
    if (remaining <= 0) break;
    const started = nowMs();
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), Math.min(timeoutMs, remaining));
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
      result = { name, path, ok: !error, status: response.status, attempts: attempt, elapsedMs: nowMs() - started, error };
      if (result.ok) return result;
    } catch (error) {
      // Never print response bodies, redirect URLs, query contents or raw errors.
      result = { name, path, ok: false, status: null, attempts: attempt, elapsedMs: nowMs() - started,
        error: controller.signal.aborted ? "Request timed out." : error.message === "Response exceeds monitor size limit." ? error.message : "Network/TLS request failed." };
    } finally { clearTimeout(timeout); }
    if (attempt < maxAttempts) {
      const delay = Math.min(5000, deadline - nowMs());
      if (delay <= 0) break;
      await wait(delay);
    }
  }
  return result;
}

export async function runMonitor({ origin = "https://ootarestaurant.de", provider = "standard", now = new Date(), ...dependencies } = {}) {
  origin = monitorOrigin(origin);
  provider = monitorProvider(provider);
  // Render Free can take roughly a minute to wake. Only the read-only home
  // check receives this bounded readiness window. Loading/suspension pages,
  // redirects and unrelated content never count as a successful application.
  const homeDependencies = provider === "render"
    ? { ...dependencies, maxAttempts: 19, totalTimeoutMs: 90000 }
    : dependencies;
  const home = await checkEndpoint({ name: "Home page", path: "/", validate: validatePage }, origin, homeDependencies);
  const checks = [home];
  if (home.ok) {
    checks.push(...await Promise.all([
      checkEndpoint({ name: "Menu page", path: "/menu", validate: validatePage }, origin, dependencies),
      checkEndpoint({ name: "Reservation availability", path: `/api/reservation/availability?date=${tomorrowInBerlin(now)}`, validate: validateAvailability }, origin, dependencies),
    ]));
  }
  return { checkedAt: now.toISOString(), origin, provider, ok: checks.every((check) => check.ok), checks,
    skipped: home.ok ? [] : ["Menu page", "Reservation availability"] };
}

export function formatReport(report) {
  const lines = ["# Oota website availability", "", `Checked: ${report.checkedAt}`, `Site: ${report.origin}`, "",
    `Result: **${report.ok ? "PASS" : "FAIL"}**`, "", "| Check | Result | HTTP | Attempts |", "| --- | --- | --- | --- |"];
  for (const item of report.checks) lines.push(`| ${item.name} | ${item.ok ? "PASS" : item.error} | ${item.status ?? "—"} | ${item.attempts} |`);
  for (const name of report.skipped) lines.push(`| ${name} | Skipped because the home page failed | — | — |`);
  if (report.provider === "render") lines.push("", "Render readiness: the home page has a maximum 90-second read-only warm-up window. Only the actual Oota page counts as ready; menu and availability retain their normal request limits.");
  lines.push("", "These are read-only page and availability checks. They do not prove that email delivery, customer sign-in, checkout or reservation submission works. No reservation, email, DNS or hosting changes are made.", "");
  return lines.join("\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const report = await runMonitor({ origin: process.env.OOTA_MONITOR_URL, provider: process.env.OOTA_MONITOR_PROVIDER });
    const output = formatReport(report);
    console.log(output);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, output);
    process.exitCode = report.ok ? 0 : 1;
  } catch {
    console.error("Monitor configuration failed. Use an HTTPS origin for OOTA_MONITOR_URL and standard or render for OOTA_MONITOR_PROVIDER.");
    process.exitCode = 2;
  }
}
