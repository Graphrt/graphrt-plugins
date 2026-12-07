# accurate

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against the guide and OpenAPI description published by ACCURATE. Not yet run against a real ACCURATE database (needs a free trial database and a developer app). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **ACCURATE Online**, the accounting software used by many Indonesian businesses. Workflows and agents can list and read sales invoices (unpaid, overdue, by date), sales orders, customer payments, supplier bills, customers, suppliers, products and the chart of accounts, and save customers and sales invoices. Nothing is deleted, approved or paid by this plugin.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [ACCURATE Online API](https://accurate.id/api-integration/) (its published OpenAPI description is at account.accurate.id/open-api/json.do).

## Features
- **Discover:** `list_databases` (your companies and their ids), `open_database` (shows the server to use; workflows only)
- **Sales:** `list_sales_invoices` (`outstanding`, `overdue`, by customer, by invoice date, by text), `get_sales_invoice`, `list_sales_orders`, `get_sales_order`, `list_sales_receipts`
- **Purchases:** `list_purchase_invoices` (`outstanding`), `get_purchase_invoice`
- **Master data:** `list_customers`, `get_customer`, `list_vendors`, `get_vendor`, `list_items`, `get_item`, `list_accounts`
- **Save:** `create_customer`, `create_sales_invoice` (agents need an opt-in)
- Lists return `next_cursor` (the next page number); `limit` is the page size (default 20, up to 100). Dates are written DD/MM/YYYY. `get_*` take `record_id` or `number`.
- **`api_request`:** any other read endpoint (GET only)

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install accurate
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `ACCURATE_ACCESS_TOKEN` | one of these | An OAuth access token (valid 15 days), or |
| `ACCURATE_CLIENT_ID`, `ACCURATE_CLIENT_SECRET`, `ACCURATE_REFRESH_TOKEN` | one of these | Your app's keys and the refresh token: the plugin renews the access token itself (a rotated refresh token is kept in memory only) |
| `ACCURATE_DATABASE_ID` | yes (except `list_databases`) | Id of the company database, from `list_databases` |
| `ACCURATE_HOST` | yes (except `list_databases`, `open_database`) | The server of that database, e.g. `https://public.accurate.id`; `open_database` shows it, and a wrong value is refused with the right one in the message |
| `ACCURATE_TOOL_ALLOW_WRITE` | no | Set to `1` to let agents call `create_customer` and `create_sales_invoice` |

A workflow node may pass `access_token` instead (needs `--trust-plugin accurate`). Agent tools never accept a credential as an argument.

## Credentials
1. Register an application in the ACCURATE developer area ([account.accurate.id/developer](https://account.accurate.id/developer)) and tick the scopes you need (for example `sales_invoice_view`, `customer_view`, `item_view`, `purchase_invoice_view`, `glaccount_view`; add `customer_save` and `sales_invoice_save` for the save operations).
2. Go through the OAuth authorization code flow described in the [ACCURATE guide](https://accurate.id/api-integration/oauth/) to get an access token and a refresh token.
3. Run `list_databases` to find `ACCURATE_DATABASE_ID`, then `open_database` once to see the `host` to use as `ACCURATE_HOST` (then ignore its session value). The plugin opens the database and keeps the session itself.
4. The *API Token* method of ACCURATE (request signing) is not supported by this plugin; use OAuth.

## Scopes
Each operation needs the matching `*_view` scope (`sales_invoice_view`, `sales_order_view`, `sales_receipt_view`, `purchase_invoice_view`, `customer_view`, `vendor_view`, `item_view`, `glaccount_view`); the save operations need `customer_save` and `sales_invoice_save`.

## Pricing
The API is included with ACCURATE Online subscriptions and has call limits described on ACCURATE's rate limit page; a 429 is `rate_limited` and is retried after `Retry-After`. A free 30-day trial database is available.

## Quick start
```bash
ACCURATE_ACCESS_TOKEN=... ACCURATE_DATABASE_ID=... ACCURATE_HOST=... graphrt run accurate/example.yaml --plugins .
```

## Agent policy
- Reads are tools. `create_customer` and `create_sales_invoice` change your books, so agents may only call them with `ACCURATE_TOOL_ALLOW_WRITE=1`; they are never retried after an unknown outcome, so use `list_*` to check before repeating.
- `open_database` returns a session code, so it is node only.
- The token and the session are sent only to `account.accurate.id` and to the `accurate.id` host you configured; any other address is refused. Not offered at all: deleting, approving, and recording payments.
- `api_request` as a tool may only GET; writes go through the operations above or a workflow node.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | No token, the token expired (15 days), or ACCURATE_DATABASE_ID is missing | Renew the token; run `list_databases` |
| `invalid_input` | ACCURATE_HOST missing or not the server of this database (the message names the right one), or ACCURATE rejected the data (its own message is shown) | Set ACCURATE_HOST as told; fix the field |
| `rate_limited` | Too many calls | Wait; the call is retried automatically |
| `not_found` | No such record | Check the id or number |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from ACCURATE's published guide (accurate.id/api-integration/api-example) and its OpenAPI description and has not been run against a real account. To mark it stable, someone must run it once against:

- an ACCURATE Online **trial database** (30 days) plus a developer app with the scopes above and an OAuth access and refresh token

Check: `list_databases`, `open_database`, then `list_customers`, `list_sales_invoices` (two pages, `outstanding` and a date range), `get_sales_invoice` and a `create_customer` all work, and the refresh-token renewal works. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
