# finance-calc

**Status:** stable · **ToS risk:** none. Local only and deterministic; every formula is checked against hand-computed values and the example ran live on 2026-12-07. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that answers everyday **money questions of a business**
without a spreadsheet: "what is the installment of a 50 million loan over 36 months?", "what price gives me a 30%
margin?", "how many units do I need to sell to break even?", "is this investment worth it?", "how many months of
cash do I have left?". It runs **fully offline**: no account, no API key, no network, no secrets. Amounts are plain
numbers in any one currency (`decimals` is 0 for Rupiah, 2 for most others).

## Features
| Operation | Business question |
|-----------|-------------------|
| `loan_schedule` | Monthly installment, total interest and the month-by-month schedule of a loan. Methods: `annuity` (bank loan, KPR), `flat` (consumer credit), `declining_principal`. Also returns the **real yearly cost** (`effective_annual_rate_percent`), which shows how much a flat rate really costs. |
| `price_margin` | From the cost and one of price, margin % or markup %, the other two and the profit per unit. Margin is on the price, markup on the cost. |
| `break_even` | Units and revenue needed to cover fixed costs, or to reach a profit target. |
| `evaluate_investment` | NPV, IRR and payback of a list of cash flows (period 0 first). |
| `cash_runway` | Months of cash left at the current net burn, rated `healthy` (6+), `watch` (3 to 6) or `critical` (under 3). |
| `compound_growth` | Future value at a fixed growth rate, or the compound growth rate (CAGR) between two values. |

Full reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install finance-calc
```
Requires Node.js 20 or newer and graphrt 0.7.0 or newer.

## Environment variables
None. The plugin asks graphrt for no network access and no secrets, and nodes have no `access_token`.

## Credentials
None.

## Scopes
None.

## Pricing
Free. Nothing is sent anywhere.

## Quick start
```bash
graphrt run finance-calc/example.yaml --plugins .
```
```json
{ "payment_first": 1660715, "payment_last": 1660738, "total_interest": 9785763, "effective_annual_rate_percent": 12.68, "schedule": [ ... ] }
```
(Annuity amounts are rounded to whole Rupiah; the last installment absorbs the rounding, so the principal repaid
adds up exactly to the loan.)

## Agent policy
Every operation only calculates, so all six are tools (effect `read`) and none needs an opt-in or an allowlist. There
is no `api_request`, no file access and no callback URL.

## Accuracy notes
- Results are rounded half away from zero to `decimals`. A bank's own table may differ by a few Rupiah if it rounds
  differently or uses actual-day interest; this plugin uses 30/360 monthly periods.
- Margin and markup are different: 30% margin means profit is 30% of the price (a 42.86% markup on the cost).
- IRR is found by bisection per period; it is left out (with a note) when the cash flows change between money out and money in more than once, or never. Payback is left out (with a note) when there is no investment or it is not earned back. A monthly IRR is not an annual rate; multiply out or compound it yourself (`loan_schedule` does it for loans).
- It is a calculator, not financial advice.

## Errors
| Kind | When | What to do |
|------|------|------------|
| `invalid_input` | A number is missing, out of range or contradictory (for example margin of 100% or more, a price at or below the unit cost in `break_even`). The message says which field and why. | Fix the value named in the message. |

## License
Apache-2.0
