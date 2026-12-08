# talenta

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against the example responses of Talenta's published Postman documentation. Not yet run against a real Talenta company (needs a sandbox company with a Mekari Developer application). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **Mekari Talenta**, the HR system (HRIS) used by many Indonesian companies. Workflows and agents can read employees, branches, a day's attendance and every clock in and out, leave and overtime requests, timesheets and the employee turnover report. The plugin is **read only** and offers **no payroll, salary, loan or tax data**.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [Mekari Talenta Data API](https://documenter.getpostman.com/view/12246328/UVR5qp6v) (HMAC backend integration).

## Features
- **Company:** `get_company_info`, `list_branches`
- **People:** `list_employees` (master data with filters by branch, organization, job position, join and change dates)
- **Attendance:** `attendance_summary` (one day), `list_attendance_activities` (clock in, clock out and breaks in a date range)
- **Time:** `list_time_off_requests` (leave), `list_overtime_requests`, `list_timesheets`
- **Reports:** `turnover_report` (headcount, joiners, leavers and the resigned employees for a year or month)
- Lists return `next_cursor` (the next page number); `limit` is the page size (10 by default, up to 100). Dates are YYYY-MM-DD.

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install talenta
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `TALENTA_CLIENT_ID` | yes | Client ID of your Mekari Developer application |
| `TALENTA_CLIENT_SECRET` | yes | Client Secret of that application (redacted everywhere) |
| `TALENTA_ENVIRONMENT` | no | `production` (default) or `sandbox` |
| `TALENTA_TOOL_ALLOW_PERSONAL_DATA` | no | Set to `1` to let agents call `list_employees`, which holds personal data |

A workflow node may pass `access_token` instead (needs `--trust-plugin talenta`). Agent tools never accept a credential as an argument.

## Credentials
1. Sign in at [developers.mekari.com](https://developers.mekari.com/) (sandbox: sandbox-developers.mekari.com) as the company owner; if you have no access, ask your Mekari representative or the Support Center.
2. Click **Create Application**, name it, pick your company, and tick only the **Authorized Scopes** you need (for example `talenta:employee:list`; leave out `talenta:payroll:all`).
3. Copy the **Client ID** and **Client Secret** (shown once) into `TALENTA_CLIENT_ID` and `TALENTA_CLIENT_SECRET`. Talenta's help center describes the same steps under "How to Set Talenta's HMAC API Access".

## Scopes
The scopes you tick when creating the application decide what the credential can read. This plugin only calls the list and report endpoints named above; keep payroll scopes off the credential you give it.

## Pricing
The API is part of Talenta's integration feature and is limited by Mekari's gateway rate limits; a 429 is `rate_limited` and is retried after `Retry-After`. Each request is signed with the current time, so keep your computer's clock correct (the gateway allows only a small clock skew).

## Quick start
```bash
TALENTA_CLIENT_ID=... TALENTA_CLIENT_SECRET=... graphrt run talenta/example.yaml --plugins .
```

## Agent policy
- Everything is read only, so every tool has the `read` effect. Payroll, salary, loan, tax and personal-detail endpoints are not offered, and `api_request` is turned off so an agent cannot reach them.
- `list_employees` returns contact and identity details (address, birth date, identity number), so agents need `TALENTA_TOOL_ALLOW_PERSONAL_DATA=1`. Attendance and leave results carry employee names; treat them under your privacy policy (UU PDP).
- The secret and each request signature are redacted from errors and results.
- `api_request` as a tool may only GET; writes go through the operations above or a workflow node.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | Wrong client id or secret, a missing scope, or a wrong computer clock (stale `Date`) | Check the credential, the scopes and the clock |
| `invalid_input` | A required date is missing or wrong, or a value is out of range (the gateway's message is shown) | Fix the parameter it names |
| `rate_limited` | Too many calls | Wait; the call is retried automatically |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from the example responses of Talenta's published Postman documentation and has not been run against a real account. To mark it stable, someone must run it once against:

- a Talenta **sandbox company** (sandbox-hr.talenta.co) with a sandbox Mekari Developer application and test employees, attendance and leave data

Check: `get_company_info`, `list_branches`, `list_employees` (two pages), `attendance_summary`, `list_time_off_requests` and `turnover_report` return real sandbox data, and the HMAC signature is accepted on a request with a query string. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
