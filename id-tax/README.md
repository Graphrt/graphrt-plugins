# id-tax

**Status:** stable · **ToS risk:** none. Local only and deterministic; rules and rounding checked against hand-computed values and the example ran live on 2026-12-07. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin of **Indonesian tax calculators** for the questions a small
business asks every month: "how much is PPN on this price?", "how much PPh do I withhold from this payment?", "how
much final tax do I owe for this month's turnover?", "what is the total of this invoice?". It runs **fully offline**:
no account, no network, no secrets. It only calculates; it files and sends nothing, and it is not tax advice.

## Features
| Operation | Business question |
|-----------|-------------------|
| `calculate_ppn` | PPN on a price, or the PPN inside a price that already includes it (default effective rate 11%). |
| `calculate_withholding` | Tax to withhold from a payment and the net amount: PPh 23 on services (2%) or on dividends, interest, royalties and prizes (15%), PPh 4(2) on rent of land and buildings (10%), PPh final for small business (0.5%), or `custom`. PPh 23 is doubled when the recipient has no NPWP. |
| `umkm_final_tax` | Monthly PPh final of 0.5% on turnover (PP 55/2022), with the Rp500 million tax-free yearly turnover of an individual counted over the year so far. |
| `invoice_totals` | Line totals, discounts, subtotal, PPN, total, and optionally the tax the customer withholds and the amount they pay. A line can be marked without PPN. |

Full reference: [OPERATIONS.md](OPERATIONS.md).

## What is built in, and what is not
Every result shows the `rate_percent` it used (and the `basis` for withholding) so you can check it, and each rate can
be overridden (a rate you type is used exactly as given; the no-NPWP doubling applies only to the built-in PPh 23 rates). Invoice lines accept only `description`, `quantity`, `unit_price`, `discount_percent` and `ppn`; a misspelled field is refused rather than ignored. Rules built in:
- **PPN:** 11% effective for non-luxury goods and services (12% applied to a tax base of 11/12 of the price, since
  1 January 2025); 12% for luxury goods.
- **PPh 23:** 2% on services, 15% on dividends (when not exempt), interest, royalties and prizes; +100% without NPWP.
- **PPh 4(2) rent of land and buildings:** 10%.
- **PPh final UMKM (PP 55/2022):** 0.5% of gross turnover; Rp500 million per year tax-free for an individual. The
  plugin does not track the time limit (7 years for individuals, 4 for companies) or whether you opted for normal
  taxation.

**Not included, on purpose:** PPh 21 on salaries (the monthly effective-rate TER tables must match the official
annex bracket by bracket), PPnBM, PPh 25 installments, e-Faktur and Coretax filing. Rules change; check the current
regulation or ask your tax consultant for anything that matters. Amounts are rounded half up to whole Rupiah.

## Installation
```bash
graphrt plugin install id-tax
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
graphrt run id-tax/example.yaml --plugins .
```

## Agent policy
All four operations only calculate, so they are tools with effect `read`. None needs an opt-in or an allowlist; there
is no `api_request`, file access or callback URL.

## Errors
| Kind | When | What to do |
|------|------|------------|
| `invalid_input` | A number is negative or above 100%, a line has no quantity or price, `kind` is unknown, or `custom` has no `rate_percent`. The message names the field. | Fix the value in the message. |

## License
Apache-2.0
