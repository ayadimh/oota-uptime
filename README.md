# Oota availability monitor

[![Oota availability](https://github.com/ayadimh/oota-uptime/actions/workflows/uptime.yml/badge.svg)](https://github.com/ayadimh/oota-uptime/actions/workflows/uptime.yml)

Independent read-only checks for https://ootarestaurant.de and the reduced-service fallback https://oota-regensburg.surge.sh at **08:07, 12:07 and 17:07 Europe/Berlin**, including weekends. This repository contains only public monitoring code; it contains no restaurant application source, secrets or customer data.

## Checks

- Home page: HTTPS, HTTP 200, expected Oota HTML; hosting suspension pages fail even if their HTTP status is 200.
- Menu page: HTTP 200 and expected HTML.
- Reservation availability: valid JSON for the next Berlin calendar day. A closed or fully booked day is a valid response.

The fallback is checked separately: homepage, menu, stylesheet and PNG logo must work. It provides static menu/contact information only. When the primary fails but the fallback works, the report says **DEGRADED** and the workflow still fails. A missing fallback also fails the workflow so backup readiness is visible.

One retry after five seconds, 15-second request timeout, 2 MiB response cap. If either home page fails, its further probes are skipped. Normally the primary receives nine requests per day and the fallback twelve. No booking, email, payment, account or DNS changes are made. The checks do not prove that login, booking submission, payment or email delivery works.

See the [Actions page](https://github.com/ayadimh/oota-uptime/actions) for each result. A failed run during an outage means the monitor detected the problem. GitHub notification delivery depends on the account settings; no custom alert recipient is configured. Email delivery has not been tested.

## Free operation and limitations

Standard GitHub-hosted runners in public repositories are free. The job uses Ubuntu, is limited to three minutes, installs no packages, uploads no artifacts and needs no secrets. Do not select paid larger runners or copy private website files into this repository.

Scheduled jobs can be delayed or dropped. Public repository schedules are automatically disabled after 60 days without repository activity: review this repository monthly and reenable disabled workflows in Actions. This is not a continuous uptime guarantee. There is no automatic DNS failover.

The repository is a monitor, not a backup of reservation data. Database and uploaded-file backups require a separate protected process.

## Run locally

Requires Node 20 or later; no dependencies.

```sh
node --test check.test.mjs
node check.mjs
```

Exit 0 means the checks passed; exit 1 means an endpoint failed; exit 2 means invalid configuration. `OOTA_MONITOR_URL` optionally selects an HTTPS origin without credentials, path or query. `OOTA_MONITOR_FALLBACK_URL` overrides the fallback origin. Response bodies are never printed.

## Sources

- [GitHub schedule syntax and time zones](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule)
- [Scheduling delays and inactivity](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
- [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
