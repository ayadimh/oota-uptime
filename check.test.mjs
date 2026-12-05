import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { checkEndpoint, formatReport, monitorOrigin, monitorProvider, runMonitor, tomorrowInBerlin, validateAvailability, validatePage } from "./check.mjs";

const html = readFileSync(new URL("./fixtures/homepage-head.html", import.meta.url), "utf8");
const menuHtml = readFileSync(new URL("./fixtures/menu-head.html", import.meta.url), "utf8");
const response = (body, status = 200, type = "text/html") => new Response(body, { status, headers: { "Content-Type": type } });
const instant = async () => {};

test("only HTTPS origins without credentials/path/query are accepted", () => {
  assert.equal(monitorOrigin(), "https://ootarestaurant.de");
  for (const url of ["http://ootarestaurant.de", "https://user:pass@ootarestaurant.de", "https://ootarestaurant.de/menu", "https://ootarestaurant.de?secret=1"]) assert.throws(() => monitorOrigin(url));
});

test("cold-start tolerance requires an explicit supported provider", () => {
  assert.equal(monitorProvider(), "standard");
  assert.equal(monitorProvider("render"), "render");
  assert.throws(() => monitorProvider("arbitrary-provider"));
});

test("Render waits for the real app after a one-minute wake-up and then checks menu and availability", async () => {
  let clock = 0;
  const calls = [];
  const report = await runMonitor({ provider: "render", nowMs: () => clock, wait: async (ms) => { clock += ms; },
    fetchFn: async (url, options) => {
      calls.push({ path: url.pathname, method: options.method, redirect: options.redirect, at: clock });
      if (url.pathname === "/" && clock < 60000) return response("<title>Render</title><main>Your service is waking up</main>");
      return url.pathname.startsWith("/api/") ? response('{"slots":[],"blocks":[]}', 200, "application/json") : response(html);
    },
  });
  assert.equal(report.ok, true);
  assert.equal(report.checks[0].attempts, 13);
  assert.equal(clock, 60000);
  assert.equal(calls.filter(call => call.path !== "/").length, 2);
  assert.ok(calls.filter(call => call.path !== "/").every(call => call.at >= 60000));
  assert.ok(calls.every(call => call.method === "GET" && call.redirect === "manual"));
  assert.ok(calls.every(call => ["/", "/menu", "/api/reservation/availability"].includes(call.path)));
});

test("Render warm-up remains bounded and never treats provider or redirect pages as the app", async () => {
  for (const failure of [() => response("<title>Render</title><main>Waking up</main>"),
    () => response(`${html} Site was paused as it reached its usage limits.`),
    () => new Response(null, { status: 302, headers: { Location: "https://unrelated.example/" } })]) {
    let clock = 0;
    const calls = [];
    const report = await runMonitor({ provider: "render", nowMs: () => clock, wait: async (ms) => { clock += ms; },
      fetchFn: async (url) => { calls.push(url.pathname); return failure(); },
    });
    assert.equal(report.ok, false);
    assert.equal(clock, 90000);
    assert.ok(calls.length <= 19);
    assert.ok(calls.every(path => path === "/"));
    assert.deepEqual(report.skipped, ["Menu page", "Reservation availability"]);
  }
});

test("Render warm-up does not increase retries for menu or availability", async () => {
  const calls = [];
  const report = await runMonitor({ provider: "render", wait: instant,
    fetchFn: async (url) => { calls.push(url.pathname); return url.pathname === "/" ? response(html) : response("bad", 503); },
  });
  assert.equal(report.ok, false);
  assert.equal(calls.filter(path => path === "/").length, 1);
  assert.equal(calls.filter(path => path === "/menu").length, 2);
  assert.equal(calls.filter(path => path === "/api/reservation/availability").length, 2);
});

test("next calendar day uses Berlin time through DST and year changes", () => {
  assert.equal(tomorrowInBerlin(new Date("2026-03-28T23:30:00Z")), "2026-03-30");
  assert.equal(tomorrowInBerlin(new Date("2026-10-24T22:30:00Z")), "2026-10-26");
  assert.equal(tomorrowInBerlin(new Date("2026-12-31T23:30:00Z")), "2027-01-02");
});

test("HTTP 200 provider suspension and unrelated pages are failures", () => {
  assert.match(validatePage(`${html} Site was paused as it reached its usage limits.`, "text/html"), /suspension/);
  assert.match(validatePage("<title>Login</title><main>Sign in</main>", "text/html"), /missing/);
  assert.equal(validatePage(html, "text/html; charset=utf-8"), null);
});

test("the live German SEO title is healthy using the site's brand and Restaurant identity", () => {
  const title = html.match(/<title>(.*?)<\/title>/)[1];
  assert.equal(title, "Indisches Restaurant in Regensburg – Authentische südindische Küche");
  assert.ok(!/oota/i.test(title));
  assert.equal(validatePage(html, "text/html; charset=utf-8"), null);
  assert.equal(validatePage(html.replace('property="og:site_name" content="Oota Regensburg"', "content='Oota Regensburg' property='og:site_name'"), "text/html"), null);
});

test("the live menu is healthy with its branded title and Restaurant identity without og:site_name", () => {
  assert.ok(!menuHtml.includes("og:site_name"));
  assert.equal(validatePage(menuHtml, "text/html; charset=utf-8"), null);
  assert.match(validatePage(menuHtml.replace('"name":"Oota South Indian Restaurant"', '"name":"Other restaurant"'), "text/html"), /missing/);
});

test("brand, canonical or a copied title alone cannot mark an unrelated page healthy", () => {
  const failures = [
    "<title>Oota Regensburg</title><main>Sign in</main>",
    '<title>Restaurant</title><link rel="canonical" href="https://ootarestaurant.de"><main>Other site</main>',
    html.replace('content="Oota Regensburg"', 'content="Other restaurant"'),
    html.replace('"name":"Oota South Indian Restaurant"', '"name":"Other restaurant"'),
    html.replace('"url":"https://ootarestaurant.de"', '"url":"https://unrelated.example"'),
    html.replace('"@type":"Restaurant"', '"@type":"WebSite"'),
    html.replace('"@type":"Restaurant"', '"@type":invalid'),
    html.replace('<main>', '<section>').replace('</main>', '</section>'),
    html.replace(/<title>.*?<\/title>/, '<title>Login | Oota Regensburg</title>'),
    html.replace('<main>', '<main><input type="password">'),
    '<title>Render</title><main>Your service is waking up</main>',
  ];
  for (const body of failures) assert.match(validatePage(body, "text/html"), /missing/);
});

test("closed or fully booked days count as healthy without inventing availability", () => {
  assert.equal(validateAvailability('{"slots":[],"blocks":[]}', "application/json"), null);
  assert.equal(validateAvailability(JSON.stringify({ slots: [{ time: "18:00", available: false, remaining: 0, blocked: true }], blocks: [] }), "application/json"), null);
  for (const body of ["no json", '{"error":"database unavailable"}', '{"slots":[{"time":"18:00"}],"blocks":[]}']) assert.ok(validateAvailability(body, "application/json"));
});

test("suspended home retries once, skips additional load and returns failure", async () => {
  const calls = [];
  const report = await runMonitor({ fetchFn: async (url, options) => { calls.push({ url, options }); return response("suspended", 503); }, wait: instant });
  assert.equal(report.ok, false);
  assert.equal(calls.length, 2);
  assert.equal(report.checks[0].status, 503);
  assert.equal(report.skipped.length, 2);
  assert.ok(calls.every(({ options }) => options.method === "GET" && options.redirect === "manual"));
});

test("successful pages also require working availability JSON", async () => {
  const report = await runMonitor({ fetchFn: async (url) => url.pathname.startsWith("/api/") ? response('{"error":"db"}', 500, "application/json") : response(html), wait: instant });
  assert.equal(report.ok, false);
  assert.equal(report.checks.length, 3);
  assert.equal(report.checks[2].status, 500);
});

test("temporary failure recovers on one retry", async () => {
  let calls = 0;
  const result = await checkEndpoint({ name: "Home", path: "/", validate: validatePage }, "https://ootarestaurant.de", {
    fetchFn: async () => ++calls === 1 ? response("bad", 503) : response(html), wait: instant,
  });
  assert.equal(result.ok, true);
  assert.equal(result.attempts, 2);
});

test("redirects are not followed or reported as healthy", async () => {
  const result = await checkEndpoint({ name: "Home", path: "/", validate: validatePage }, "https://ootarestaurant.de", {
    fetchFn: async () => new Response(null, { status: 302, headers: { Location: "https://unrelated.example/?secret=value" } }), wait: instant,
  });
  assert.equal(result.ok, false);
  assert.equal(result.error, "HTTP 302");
  assert.ok(!JSON.stringify(result).includes("secret"));
});

test("network errors are sanitized", async () => {
  const result = await checkEndpoint({ name: "Home", path: "/", validate: validatePage }, "https://ootarestaurant.de", {
    fetchFn: async () => { throw new Error("private message or secret"); }, wait: instant,
  });
  assert.equal(result.error, "Network/TLS request failed.");
});

test("slow responses time out and large responses are capped", async () => {
  const endpoint = { name: "Home", path: "/", validate: validatePage };
  const timeout = await checkEndpoint(endpoint, "https://ootarestaurant.de", { timeoutMs: 5, wait: instant,
    fetchFn: async (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new Error("aborted")))),
  });
  assert.equal(timeout.error, "Request timed out.");
  const oversized = await checkEndpoint(endpoint, "https://ootarestaurant.de", { fetchFn: async () => response("x".repeat(2 * 1024 * 1024 + 1)), wait: instant });
  assert.equal(oversized.error, "Response exceeds monitor size limit.");
});

test("report states that email and booking completion are not tested", async () => {
  const report = await runMonitor({ fetchFn: async (url) => url.pathname.startsWith("/api/") ? response('{"slots":[],"blocks":[]}', 200, "application/json") : response(html), wait: instant });
  assert.equal(report.ok, true);
  assert.match(formatReport(report), /do not prove that email delivery/);
  assert.match(formatReport(report), /\*\*PASS\*\*/);
});
