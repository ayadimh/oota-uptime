import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { cronOrigin, runScheduledJob, scheduledJobs, validCronResult,
  executionTimeoutMs, warmupTimeoutMs, warmupRetryDelayMs } from "./run.mjs";

const origin = "https://oota-regensburg.onrender.com";
const secret = "test-only-not-a-real-secret";
const baseEnv = {
  OOTA_EXTERNAL_CRON_ENABLED: "true", OOTA_PREVIOUS_CRON_DISABLED: "true",
  OOTA_CRON_ORIGIN: origin, CRON_SECRET: secret,
  GITHUB_REPOSITORY: "ayadimh/oota-uptime", GITHUB_REF: "refs/heads/main",
  GITHUB_RUN_ATTEMPT: "1", GITHUB_EVENT_NAME: "schedule",
  OOTA_CRON_MODE: "scheduled", OOTA_CRON_SCHEDULE: "0 9 * * *",
};
const now = new Date("2026-12-05T09:05:00Z");
const profile = () => Response.json({ restaurant: { name: "Oota Regensburg" } });

function harness(overrides = {}) {
  const calls = [];
  const waits = [];
  return {
    calls, waits,
    run: (options = {}) => runScheduledJob({
      env: baseEnv, now,
      fetchFn: async (url, init) => {
        calls.push({ url: String(url), init });
        return new URL(url).pathname === "/api/restaurant-profile"
          ? profile() : Response.json({ sent: 2, failed: 0 });
      },
      wait: async (ms) => waits.push(ms),
      ...overrides, ...options,
    }),
  };
}

test("default and either missing activation gate perform no network requests", async () => {
  for (const env of [{}, { ...baseEnv, OOTA_EXTERNAL_CRON_ENABLED: "false" },
    { ...baseEnv, OOTA_PREVIOUS_CRON_DISABLED: "false" }]) {
    const h = harness();
    assert.equal((await h.run({ env })).status, "disabled");
    assert.equal(h.calls.length, 0);
  }
});

test("repository, branch, rerun and event guards fail closed before network access", async () => {
  for (const change of [
    { GITHUB_REPOSITORY: "attacker/fork" }, { GITHUB_REF: "refs/heads/preview" },
    { GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_RUN_ATTEMPT: undefined },
    { GITHUB_EVENT_NAME: "pull_request" }, { OOTA_CRON_SCHEDULE: "0 10 * * *" },
    { OOTA_CRON_MODE: "../../admin" }, { GITHUB_EVENT_NAME: "workflow_dispatch" },
  ]) {
    const h = harness();
    assert.equal((await h.run({ env: { ...baseEnv, ...change } })).status, "blocked");
    assert.equal(h.calls.length, 0);
  }
});

test("a delayed event outside its UTC hour/window cannot send a different batch", async () => {
  for (const timestamp of ["2026-12-05T08:59:00Z", "2026-12-05T09:45:00Z", "2026-12-05T10:01:00Z"]) {
    const h = harness();
    assert.equal((await h.run({ now: new Date(timestamp) })).reason,
      "outside_scheduled_utc_window_review_missed_run");
    assert.equal(h.calls.length, 0);
  }
});

test("only reviewed canonical/Render HTTPS origins can receive the credential", async () => {
  for (const value of ["https://ootarestaurant.de", origin, "https://oota-regensburg-ab12.onrender.com/"]) {
    assert.equal(cronOrigin(value), value.replace(/\/$/, ""));
  }
  for (const value of [undefined, "http://ootarestaurant.de", "https://127.0.0.1", "https://other.onrender.com",
    "https://oota-regensburg.netlify.app", "https://ootarestaurant.de.attacker.test", "https://a:b@ootarestaurant.de",
    `${origin}:8443`, `${origin}/api/cron/reminder`, `${origin}?secret=x`, `${origin}#x`]) {
    const h = harness();
    assert.equal((await h.run({ env: { ...baseEnv, OOTA_CRON_ORIGIN: value } })).reason, "invalid_origin");
    assert.equal(h.calls.length, 0);
  }
});

test("missing or malformed credentials fail before warm-up", async () => {
  for (const value of [undefined, "", "  ", "secret\nheader", " secret "]) {
    const h = harness();
    assert.equal((await h.run({ env: { ...baseEnv, CRON_SECRET: value } })).reason, "missing_or_invalid_cron_secret");
    assert.equal(h.calls.length, 0);
  }
});

test("cold-start HTML is retried only through the public warm-up endpoint", async () => {
  const calls = [];
  const h = harness({ fetchFn: async (url, init) => {
    calls.push({ url: String(url), init });
    if (calls.length < 3) return new Response("Render starting", { headers: { "content-type": "text/html" } });
    return calls.length === 3 ? profile() : Response.json({ sent: 0 });
  } });
  assert.equal((await h.run()).status, "completed");
  assert.deepEqual(h.waits, [30_000, 30_000]);
  assert.equal(calls.length, 4);
  for (const call of calls.slice(0, 3)) {
    assert.equal(call.url, `${origin}/api/restaurant-profile`);
    assert.equal(call.init.headers.Authorization, undefined);
  }
  assert.equal(calls[3].init.headers.Authorization, `Bearer ${secret}`);
  for (const call of calls) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.redirect, "manual");
    assert.equal(call.init.cache, "no-store");
  }
  assert.ok(warmupTimeoutMs * 3 + warmupRetryDelayMs * 2 + executionTimeoutMs < 5 * 60_000);
});

test("failed warm-up never reaches a cron endpoint or exposes errors", async () => {
  for (const makeResponse of [
    () => new Response("private diagnostics", { status: 503 }),
    () => Response.json({ restaurant: { name: "Unrelated site" } }),
    () => new Response("", { status: 302, headers: { location: "https://attacker.test" } }),
    () => Response.json({ restaurant: { name: "Oota" }, oversized: "x".repeat(70_000) }),
    () => { throw new Error(`${secret} guest@example.test`); },
  ]) {
    const calls = [];
    const h = harness({ fetchFn: async (url, init) => { calls.push({ url, init }); return makeResponse(); } });
    const report = await h.run();
    assert.equal(report.reason, "readonly_warmup_failed_cron_not_called");
    assert.equal(calls.length, 3);
    assert.ok(calls.every((call) => new URL(call.url).pathname === "/api/restaurant-profile"));
    assert.ok(!JSON.stringify(report).includes(secret));
    assert.ok(!JSON.stringify(report).includes("guest@example.test"));
  }
});

test("workflow_dispatch is always read-only preflight and needs no credential", async () => {
  const h = harness();
  const report = await h.run({ env: { ...baseEnv, GITHUB_EVENT_NAME: "workflow_dispatch",
    OOTA_CRON_MODE: "preflight", CRON_SECRET: undefined,
    OOTA_EXTERNAL_CRON_ENABLED: "false", OOTA_PREVIOUS_CRON_DISABLED: "false" } });
  assert.equal(report.status, "preflight_passed");
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0].init.headers.Authorization, undefined);
});

test("each existing UTC schedule maps to exactly one unchanged cron route", async () => {
  for (const [schedule, job] of Object.entries(scheduledJobs)) {
    const calls = [];
    const h = harness({ fetchFn: async (url, init) => {
      calls.push({ url: String(url), init });
      return calls.length === 1 ? profile() : Response.json({
        sent: ["reminder", "feedback"].includes(job) ? 0 : true,
      });
    } });
    const date = new Date(`2026-07-01T${schedule.split(" ")[1].padStart(2, "0")}:07:00Z`);
    assert.equal((await h.run({ now: date, env: { ...baseEnv, OOTA_CRON_SCHEDULE: schedule } })).status, "completed");
    assert.equal(calls.length, 2);
    assert.equal(calls[1].url, `${origin}/api/cron/${job}`);
    assert.equal(calls[1].init.headers.Authorization, `Bearer ${secret}`);
  }
});

test("mail HTTP errors, partial sends, invalid bodies and network ambiguity are never retried", async () => {
  const cases = [
    [() => new Response(`${secret} guest@example.test`, { status: 401 }), "failed"],
    [() => new Response("", { status: 307, headers: { location: "https://attacker.test" } }), "failed"],
    [() => new Response("server error", { status: 500 }), "failed"],
    [() => Response.json({ sent: 2, failed: 1 }), "partial"],
    [() => Response.json({ sent: true }), "unknown"],
    [() => new Response("not-json", { headers: { "content-type": "application/json" } }), "unknown"],
    [() => Response.json({ sent: 2, failed: "1" }), "unknown"],
    [() => { throw new Error(`${secret} guest@example.test`); }, "unknown"],
  ];
  for (const [makeResponse, expectedStatus] of cases) {
    let calls = 0;
    const h = harness({ fetchFn: async () => ++calls === 1 ? profile() : makeResponse() });
    const report = await h.run();
    assert.equal(report.status, expectedStatus);
    assert.equal(calls, 2, "one warm-up, exactly one mail request");
    assert.deepEqual(h.waits, []);
    assert.ok(!JSON.stringify(report).includes(secret));
    assert.ok(!JSON.stringify(report).includes("guest@example.test"));
  }
});

test("a mail deadline abort is ambiguous and never resends", async () => {
  let calls = 0;
  const h = harness({ executionDeadlineMs: 5, fetchFn: async (_url, init) => {
    if (++calls === 1) return profile();
    return new Promise((_resolve, reject) => init.signal.addEventListener("abort", () => reject(new Error("timeout")), { once: true }));
  } });
  assert.equal((await h.run()).reason, "delivery_not_confirmed_no_retry");
  assert.equal(calls, 2);
});

test("success contracts reject negative, fractional or mismatched send fields", () => {
  assert.equal(validCronResult("briefing", { sent: true }), true);
  assert.equal(validCronResult("digest", { sent: true }), true);
  assert.equal(validCronResult("reminder", { sent: 0 }), true);
  assert.equal(validCronResult("feedback", { sent: 0, skipped: 0 }), true);
  for (const body of [null, {}, { sent: -1 }, { sent: 1.5 }, { sent: true }, { sent: 1, failed: -1 }]) {
    assert.equal(validCronResult("reminder", body), false);
  }
});

test("workflow template preserves exact schedules and cannot activate without both repository gates", () => {
  const template = new URL("./business-email-cron.yml", import.meta.url);
  const workflow = new URL("../../.github/workflows/business-email-cron.yml", import.meta.url);
  const yaml = readFileSync(existsSync(template) ? template : workflow, "utf8");
  assert.deepEqual([...yaml.matchAll(/cron: '([^']+)'/g)].map((match) => match[1]), Object.keys(scheduledJobs));
  assert.match(yaml, /vars\.OOTA_EXTERNAL_CRON_ENABLED == 'true'/);
  assert.match(yaml, /vars\.OOTA_PREVIOUS_CRON_DISABLED == 'true'/);
  assert.match(yaml, /environment: oota-cron-production/);
  assert.match(yaml, /secrets\.OOTA_CRON_SECRET/);
  assert.match(yaml, /github\.event_name == 'schedule' && secrets\.OOTA_CRON_SECRET/);
  assert.match(yaml, /cancel-in-progress: false/);
  assert.match(yaml, /contents: read/);
  assert.doesNotMatch(yaml, /pull_request|push:|upload-artifact|runs-on:.*large/);
});
