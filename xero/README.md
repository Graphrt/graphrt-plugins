# xero

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against fixtures from Xero's published OpenAPI description. Not yet run against a real Xero organisation (needs a Xero Demo Company). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **Xero**, the cloud accounting software used by small and mid-size businesses around the world. Workflows and agents can read invoices and bills, customers and suppliers, the chart of accounts, payments, bank transactions and the main reports (profit and loss, balance sheet, trial balance, who owes you), and create invoices and contacts. It never emails an invoice, takes a payment or voids anything.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [Xero Accounting API 2.0](https://developer.xero.com/documentation/api/accounting/overview).

## Features
- **Organisation:** `list_connections` (the organisations you may use and their ids), `get_organisation`
- **Invoices and bills:** `list_invoices` (filter by status, customer, number, text; 100 per page), `get_invoice`, `create_invoices` (use status DRAFT to review in Xero first)
- **Contacts:** `list_contacts`, `get_contact`, `create_contacts`
- **Books:** `list_accounts`, `list_payments`, `list_bank_transactions`, `list_items`
- **Reports:** `profit_and_loss`, `balance_sheet`, `trial_balance`, `aged_receivables`
- **`api_request`:** any other read endpoint
- Lists return `next_cursor` (the next page number); `limit` is the page size (up to 1000).

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install xero
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `XERO_TENANT_ID` | yes (except `list_connections`) | Id of the Xero organisation; find it with `list_connections` |
| `XERO_ACCESS_TOKEN` | one of these | An OAuth2 access token (lasts 30 minutes), or |
| `XERO_CLIENT_ID`, `XERO_CLIENT_SECRET` | one of these | A [Custom Connection](https://developer.xero.com/documentation/guides/oauth2/custom-connections/) app: the plugin fetches and renews tokens itself (`client_credentials`) |
| `XERO_TOOL_ALLOW_WRITE` | no | Set to `1` to let agents call `create_invoices` and `create_contacts` |

A workflow node may pass `access_token` instead (needs `--trust-plugin xero`). Agent tools never accept a credential as an argument.

## Credentials
1. Create an app at [developer.xero.com/app/manage](https://developer.xero.com/app/manage).
2. For unattended workflows choose a **Custom Connection** (one organisation, paid by Xero) and set `XERO_CLIENT_ID` and `XERO_CLIENT_SECRET`. Copy the organisation id with `list_connections`.
3. Otherwise get an access token with the authorization code flow and set `XERO_ACCESS_TOKEN`; it expires after 30 minutes and Xero rotates refresh tokens on every use, so this plugin does not keep one.

## Scopes
Custom Connection apps get the scopes you tick: `accounting.transactions` (or `.read`), `accounting.contacts` (or `.read`), `accounting.settings.read`, `accounting.reports.read`. `list_connections` needs no scope.

## Pricing
The API is free to call but needs a Xero subscription (a free Demo Company is available for testing). Limits: 60 calls per minute and 5000 per day per organisation, 5 at the same time; a 429 is `rate_limited` and is retried after `Retry-After`. Custom Connections are billed by Xero.

## Quick start
```bash
XERO_TENANT_ID=... XERO_ACCESS_TOKEN=... graphrt run xero/example.yaml --plugins .
```

## Agent policy
- Reads are tools. `create_invoices` and `create_contacts` change your books, so agents may only call them with `XERO_TOOL_ALLOW_WRITE=1`; they carry an `Idempotency-Key`, so repeating the same call is safe.
- Not offered at all: emailing an invoice, recording payments, voiding, deleting and attachments.
- `api_request` as a tool may only GET; writes go through the operations above or a workflow node.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | No token or tenant id, the token expired (30 minutes), or the app lacks a scope | Renew `XERO_ACCESS_TOKEN`, or use client credentials; check `XERO_TENANT_ID` |
| `invalid_input` | Xero rejected the data (a ValidationException lists each problem) | Fix the invoice or contact fields it names |
| `rate_limited` | 60 calls a minute exceeded | Wait; the call is retried automatically |
| `not_found` | The id does not exist in this organisation | Check the id and the organisation |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from Xero's published OpenAPI description (XeroAPI/Xero-OpenAPI) and has not been run against a real account. To mark it stable, someone must run it once against:

- a Xero **Demo Company** organisation (free) with a Custom Connection app or an OAuth2 access token with the scopes above

Check: `list_connections`, `get_organisation`, `list_invoices`, `profit_and_loss` and a DRAFT `create_invoices` all return real data, and a second identical `create_invoices` call with the same body is deduplicated. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
