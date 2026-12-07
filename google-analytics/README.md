# google-analytics

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested with fakes, checked live only with an invalid credential (auth_error). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for Google Analytics 4: reports through the
[Data API v1beta](https://developers.google.com/analytics/devguides/reporting/data/v1/rest) and account, property
and data stream discovery through the [Admin API v1beta](https://developers.google.com/analytics/devguides/config/admin/v1/rest).
It is read-only. Universal Analytics properties are not supported (Google shut them down).

Built with the [declarative REST layer](../docs/declarative-plugins.md): [`definition.mjs`](definition.mjs). Google
credentials use the same auth files as `google-sheets` (google-auth, google-token-endpoint and service-account,
copied unchanged into [`lib/`](lib/)) through [`lib/google-rest-auth.mjs`](lib/google-rest-auth.mjs), copied
unchanged from `google-docs`. [`lib/report-fields.mjs`](lib/report-fields.mjs) lets reports take plain
dimension and metric names.

## Features
- **`run_report`:** dimensions × metrics over up to 4 date ranges, with dimension and metric filters, sorting,
  `limit`/`offset` (up to 250,000 rows; `rowCount` gives the total), totals (`metric_aggregations`), comparisons,
  cohorts and currency
- **`run_realtime_report`:** the last 30 minutes (60 for Analytics 360), up to 2 minute ranges
- **`run_pivot_report`:** pivot tables
- **`batch_run_reports`:** up to 5 reports in one call (each item uses the API's field names: `dateRanges`,
  `orderBys`, ...)
- **`get_metadata`:** every dimension and metric of a property, including custom ones (`property_id: "0"` for the
  common ones only)
- **`check_compatibility`:** which dimensions and metrics can be combined
- **`list_account_summaries`**, **`list_properties`**, **`get_property`**, **`list_data_streams`:** find property
  ids, time zones, currencies and measurement ids (Admin API)
- **`api_request`:** any other Data API endpoint (GET only for agents)

`dimensions` and `metrics` take names (`[country, activeUsers]`) or the API's objects (`{"name": "conversionRate",
"expression": "..."}`). Dates are `YYYY-MM-DD`, `today`, `yesterday` or `NdaysAgo`. Metric values come back as
strings in `rows[].metricValues[].value`. Full reference: [OPERATIONS.md](OPERATIONS.md).

## Prerequisites
- Node.js >= 20, graphrt with plugin support
- A Google Cloud project with the **Google Analytics Data API** and the **Google Analytics Admin API** enabled

## Installation
```bash
graphrt plugin install ./google-analytics
```

## Configuration
| Env var | Purpose |
|---|---|
| `GOOGLE_REFRESH_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` | OAuth refresh trio (scope `analytics.readonly`) |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Path to a service account key file; add the service account's email as a Viewer of each property (Admin → Property access management) |
| `GOOGLE_ACCESS_TOKEN` | A ready access token (used only when neither of the above is set) |

Credential order: a node's `access_token` (needs `--trust-plugin google-analytics`), then the refresh trio, then the
service account, then `GOOGLE_ACCESS_TOKEN`. `GOOGLE_ACCESS_TOKEN` is ignored whenever a grant is configured (the
plugin cannot refresh after a 401). Grant tokens are cached in memory until a minute before they expire. If Google revokes a cached token early,
calls fail with `auth_error` until the cache entry expires (at most an hour) or the plugin restarts.

### Getting the credentials
1. Google Cloud console: enable the Google Analytics Data API and the Google Analytics Admin API.
2. Either create an OAuth client and get a refresh token for `https://www.googleapis.com/auth/analytics.readonly`,
   or create a service account, download a JSON key and give its `client_email` the Viewer role on the GA4
   property (or account).

**Pricing / limits:** the APIs are free; each report costs quota tokens (more for long ranges and many
dimensions). Standard properties get 200,000 tokens a day and 40,000 an hour per property, 14,000 an hour per
project and property, and 10 concurrent requests; Analytics 360 gets more. Pass `return_property_quota: true` to
see what is left. Exhausted quota is `rate_limited`.

## Quick Start
```bash
GOOGLE_REFRESH_TOKEN=... GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... graphrt run google-analytics/example.yaml --plugins .
```
Set `property_id` in [`example.yaml`](example.yaml) to one of your properties. `property_id` is the numeric id (`123456789`) or the
resource name (`properties/123456789`); measurement ids like `G-ABC123` and other values are refused before any
request.

## Usage
```yaml
- id: top_pages
  type: google-analytics.run_report
  property_id: "{{#start.property#}}"
  dimensions: [pagePath]
  metrics: [screenPageViews, activeUsers]
  date_ranges: [{ startDate: 28daysAgo, endDate: yesterday }]
  dimension_filter: { filter: { fieldName: country, stringFilter: { value: Indonesia } } }
  order_bys: [{ metric: { metricName: screenPageViews }, desc: true }]
  limit: 20
- id: now
  type: google-analytics.run_realtime_report
  property_id: "{{#start.property#}}"
  metrics: [activeUsers]
```

## Agent policy
Every operation only reads and is an agent tool. The report methods are POSTs, declared `idempotent` because they
change nothing, so they are retried after timeouts and 5xx. `api_request` is GET-only for agents and reaches only
the Data API host. Agent results over 100,000 characters are cut and marked `truncated: true` (with
`total_chars`); narrow the report (`limit`, fewer dimensions) or run it from a workflow node to get everything.

## Per-user tokens (multi-user agents)

Set `GOOGLE_ANALYTICS_TOOL_TOKEN_SOURCE=context` when one agent serves many end users: every tool call then uses the end user's own
token, sent by graphrt per call from the `agent` node's `tool_context` (needs a graphrt host with tool call context
and `--trust-plugin google-analytics`):

```yaml
tools: [google-analytics/run_report]
tool_context:
  google-analytics:
    access_token: "{{#start.google_analytics_token#}}"   # the end user's token, e.g. from your app's login
```

- `access_token` is a Google OAuth access token of that user with the scopes this plugin needs.
- A tool call without it (missing, empty or masked) is refused with `auth_error` before any request. Tools never fall
  back to `GOOGLE_ACCESS_TOKEN`, `GOOGLE_REFRESH_TOKEN`, `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET`, `GOOGLE_SERVICE_ACCOUNT_JSON` in this mode; workflow nodes still use them.
- The token is redacted from tool results and errors and never logged. The other tool limits above still apply.
- Unset (or `env`) keeps the default: tools use the env credential. Any other value refuses every tool call.

## Errors
Errors are `{"error": {"code", "message", "status"}}`, mapped by `status`: `UNAUTHENTICATED` → `auth_error`,
`PERMISSION_DENIED` → `permission_denied` (no access to the property, or an API not enabled), `NOT_FOUND` →
`not_found`, `INVALID_ARGUMENT` (unknown or incompatible fields: use `check_compatibility`) → `invalid_input`,
`RESOURCE_EXHAUSTED`/429 (quota tokens) → `rate_limited`. Empty or non-name `dimensions`/`metrics` items are
refused before any request.

## Testing
```bash
npm test          # from the repo root
```
Generated contract suite plus tests for the name shorthand, input checks (empty `metrics`, empty batch, string
numbers, wrong types), retries, error mapping, result truncation for agents, and the credential flows (refresh
trio, service account JWT, static token, rejected grants, secrets absent from errors; all against fakes, never the
network). Verified live only with an invalid token (`auth_error`).

## Changelog
All notable changes to this plugin. Versions match the `google-analytics-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [1.0.0-beta.1] - Unreleased

#### Changed
- Beta release after a full audit (input validation, error handling, agent-safety policy, tests for every operation). Not yet stable: see *To reach stable* below.

#### To reach stable
A maintainer must run this plugin's read operations (for example `get_metadata`, `check_compatibility`, `list_account_summaries`) against a real account of the service, and its write or paid operations on a test account, and record the result and date in the pull request that sets `plugin-status.json` to `stable`. Until then it has only been checked with fixtures and, live, with an invalid credential.

## License
Apache-2.0
