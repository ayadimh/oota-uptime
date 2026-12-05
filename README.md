# Oota availability monitor

[![Oota availability](https://github.com/ayadimh/oota-uptime/actions/workflows/uptime.yml/badge.svg)](https://github.com/ayadimh/oota-uptime/actions/workflows/uptime.yml)

Independent read-only checks for https://ootarestaurant.de at **08:07, 12:07 and 17:07 Europe/Berlin**, including weekends. This repository contains only public monitoring code; it contains no restaurant application source, secrets or customer data.

## Checks

- Home page: HTTPS, HTTP 200, expected Oota HTML; hosting suspension pages fail even if their HTTP status is 200.
- Menu page: HTTP 200 and expected HTML.
- Reservation availability: valid JSON for the next Berlin calendar day. A closed or fully booked day is a valid response.

The workflow explicitly selects Render readiness mode: the read-only home page gets a maximum 90-second warm-up window, at most 19 attempts with five-second gaps and a maximum 15 seconds per request (shortened at the deadline). Only real Oota content counts as ready; loading/suspension pages and redirects fail. Menu and availability retain one retry after five seconds and a 15-second request timeout. Responses are capped at 2 MiB. If the home page fails, further probes are skipped. No booking, email, payment, account or DNS changes are made. The checks do not prove that login, booking submission, payment or email delivery works.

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

Exit 0 means the checks passed; exit 1 means an endpoint failed; exit 2 means invalid configuration. `OOTA_MONITOR_URL` optionally selects an HTTPS origin without credentials, path or query. Set `OOTA_MONITOR_PROVIDER=render` to allow Render Free to wake; `standard` (the default) gives the home page the normal one-retry policy. This is a bounded readiness check, not a keep-alive mechanism between the three daily runs. Response bodies are never printed.

## Sources

- [GitHub schedule syntax and time zones](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#onschedule)
- [Scheduling delays and inactivity](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)
- [GitHub Actions billing](https://docs.github.com/en/billing/concepts/product-billing/github-actions)
- [Render Free idle and wake-up behavior](https://render.com/docs/free)
