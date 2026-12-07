# reconcile

**Status:** stable · **ToS risk:** none. Local only and deterministic; matching rules tested with hand-made statements and the example ran live on 2026-12-07. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for the monthly chore of **matching the bank statement with
invoices or the ledger**. It runs **fully offline**: no account, no network, no secrets. Give it the rows from your
bank export and from your sales or accounting data (read them with `excel-csv`, `google-sheets` or a database
plugin); it pairs what belongs together and lists what is left over on each side. It changes nothing anywhere.

## Features
- **`match_transactions`:** pairs each bank row with at most one record. A pair needs the same amount (within
  `amount_tolerance`, for example a transfer fee) and dates within `date_window_days`. When a record's `reference`
  (invoice number) appears in the bank description the match is **confirmed**; otherwise it is **likely** (same
  day, same amount) or **possible**, and a person should look. `require_reference` makes it strict. Money out (negative)
  matches an invoice by absolute value unless `ignore_sign: false`.
- **`find_duplicates`:** the same amount and description entered twice within a few days.

Rows: `{id, date, amount, description or reference}`. Dates are `2026-12-01` or Indonesian `01/12/2026`; amounts are
numbers or text such as `"1500000.50"`, `"1,500,000.50"`, `"1.500.000,50"` or `"Rp 1.500.000"` (a lone `1.500` or `1,500` is refused as ambiguous). A record without `reference` uses its `id` as the reference. Up to 5000 rows per side per call (split by month beyond that).

Full reference: [OPERATIONS.md](OPERATIONS.md).

## Limits to know
- Order of work: first rows whose reference is in the bank description (best amount and date first), then the rest by closest amount and date, row by row. A reference counts only as a whole token (`INV-1` does not match `INV-12`).
- One bank row to one record. A single payment that settles several invoices (or the reverse) shows up as unmatched;
  sort those by hand.
- Matching is only as good as the dates and references in your data; always review "possible" matches.

## Installation
```bash
graphrt plugin install reconcile
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer.

## Environment variables
None. No network access and no secrets are requested.

## Credentials
None.

## Scopes
None.

## Pricing
Free. Nothing is sent anywhere.

## Quick start
```bash
graphrt run reconcile/example.yaml --plugins .
```

## Agent policy
Both operations only compare the rows they are given, so they are tools with effect `read`; no opt-in or allowlist is needed. There is no `api_request`, file access or callback URL.

## License
Apache-2.0

## Errors
| Kind | When | What to do |
|------|------|------------|
| `invalid_input` | A list is empty or over 5000 rows, an amount is not a number, or a date is missing, unreadable or does not exist (31/02). The message says which row and field. | Fix that row. |
