# quickbooks

**Status:** beta · **ToS risk:** none. Official API; reviewed and unit-tested against fixtures from Intuit's API reference. Not yet run against a real QuickBooks company (needs a sandbox company). See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **QuickBooks Online**, the accounting software of Intuit used by small businesses worldwide. Workflows and agents can search any record with the read-only query language, fetch single invoices, customers, suppliers, bills, products and accounts, pull the main reports (profit and loss, balance sheet, cash flow, trial balance, who owes you), and create invoices and customers. It never emails an invoice, records a payment or deletes anything.

Built with the [declarative REST layer](../docs/declarative-plugins.md) (`definition.mjs`), targeting the [QuickBooks Online Accounting API v3](https://developer.intuit.com/app/developer/qbo/docs/api/accounting/all-entities/account) (minor version 75).

## Features
- **Company:** `get_company_info`
- **Search:** `query` runs a read-only SELECT of the QuickBooks query language, e.g. `select * from Invoice where Balance > '0' maxresults 50`; page with `startposition` and `maxresults` inside the query
- **Single records:** `get_invoice`, `get_customer`, `get_vendor`, `get_bill`, `get_item`, `get_account`
- **Reports:** `profit_and_loss`, `balance_sheet`, `cash_flow`, `trial_balance`, `aged_receivables`
- **Writes:** `create_invoice`, `create_customer` (agents need an opt-in)
- **`api_request`:** any other read endpoint (GET only)

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install quickbooks
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer. This is a beta release (`1.0.0-beta.1`): see [To become stable](#to-become-stable).

## Environment variables
| Variable | Required | What it is |
|---|---|---|
| `QUICKBOOKS_REALM_ID` | yes | The company id (digits) |
| `QUICKBOOKS_ENVIRONMENT` | no | `production` (default) or `sandbox` |
| `QUICKBOOKS_ACCESS_TOKEN` | one of these | An OAuth2 access token (lasts 1 hour), or |
| `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET`, `QUICKBOOKS_REFRESH_TOKEN` | one of these | Your app's keys and the refresh token of the connection: the plugin renews access tokens itself |
| `QUICKBOOKS_TOOL_ALLOW_WRITE` | no | Set to `1` to let agents call `create_invoice` and `create_customer` |

A workflow node may pass `access_token` instead (needs `--trust-plugin quickbooks`). Agent tools never accept a credential as an argument.

## Credentials
1. Create an app at [developer.intuit.com](https://developer.intuit.com) and enable the **QuickBooks Online Accounting** scope (`com.intuit.quickbooks.accounting`).
2. Connect a company with the OAuth 2.0 flow (or the OAuth Playground) to get the **realm id** and a **refresh token**.
3. Set `QUICKBOOKS_CLIENT_ID`, `QUICKBOOKS_CLIENT_SECRET`, `QUICKBOOKS_REFRESH_TOKEN` and `QUICKBOOKS_REALM_ID`. Intuit can issue a new refresh token when it renews an access token; the plugin keeps the newest one in memory only, so for long-running use keep the latest one in your secret store (a refresh token is valid for 100 days of use) or supply `QUICKBOOKS_ACCESS_TOKEN` from your own token service.

## Scopes
`com.intuit.quickbooks.accounting` covers every operation here.

## Pricing
The accounting API is free to call, but a connected company needs a QuickBooks Online subscription (a free sandbox company is available). Limits: 500 requests per minute per company and 10 at the same time; a 429 is `rate_limited` and is retried after `Retry-After`. Intuit's app and partner terms may change what API use costs; check them for your app.

## Quick start
```bash
QUICKBOOKS_REALM_ID=... QUICKBOOKS_ACCESS_TOKEN=... graphrt run quickbooks/example.yaml --plugins .
```

## Agent policy
- Reads, including `query`, are tools. The query language only supports SELECT, so it cannot change data.
- `create_invoice` and `create_customer` change your books, so agents may only call them with `QUICKBOOKS_TOOL_ALLOW_WRITE=1`. They are never retried after an unknown outcome; use `query` to check before repeating.
- Not offered at all: emailing an invoice, recording payments, voiding and deleting.
- `api_request` as a tool may only GET; writes go through the operations above or a workflow node.

## Errors
| Kind | When | What to do |
|---|---|---|
| `auth_error` | No token, or the token expired (1 hour), or the app lacks the scope | Renew the token or use the refresh-token variables |
| `invalid_input` | QuickBooks rejected the data (the message carries QuickBooks' own detail) | Fix the field it names |
| `rate_limited` | Too many calls | Wait; the call is retried automatically |
| `not_found` | The id does not exist in this company | Check the id and `QUICKBOOKS_ENVIRONMENT` |

## To become stable
This plugin is **beta** because it is tested only against fixtures taken from Intuit's published API reference samples and has not been run against a real account. To mark it stable, someone must run it once against:

- a QuickBooks **sandbox company** (free) with an app that has the accounting scope and a refresh token

Check: `get_company_info`, `query`, `get_invoice`, `profit_and_loss` and a `create_customer` all return real data, and the refresh-token renewal works across more than one hour. Then change its status in `plugin-status.json` and release `1.0.0`.

## License
Apache-2.0
