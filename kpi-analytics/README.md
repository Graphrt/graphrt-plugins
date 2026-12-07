# kpi-analytics

**Status:** stable · **ToS risk:** none. Local only and deterministic; checked against hand-computed statistics and the example ran live on 2026-12-07. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin with the **KPI maths behind business reports**: "are we up or
down against last month?", "are we on target?", "what looks wrong in these daily numbers?", "which products make most
of the money?". It runs **fully offline**: no account, no network, no secrets. Pair it with a data plugin (sheets, SQL)
that fetches the numbers.

## Features
| Operation | Business question |
|-----------|-------------------|
| `compare_periods` | This period against another: change, percentage, up/down and better/worse (for costs, lower is better). |
| `target_status` | Actual against target with a green, amber or red light (default green at 100%, amber at 80%), and with `elapsed_percent` whether you are ahead of pace and where you will end up. |
| `summarize_series` | Total, average, median, lowest, highest, spread and the percentage change between periods. |
| `find_anomalies` | Numbers that stand out (a sudden drop in sales, a spike in refunds), by the IQR rule (default, threshold 1.5) or z-score (threshold 3; each number is compared with the average of all the others, so one huge outlier cannot hide itself). |
| `abc_analysis` | Ranks items by value into A (the few making about 80% of the total), B (next 15%) and C (the long tail); the item that crosses a threshold stays in the higher class. |

`target_status` takes amounts of 0 or more. Full reference: [OPERATIONS.md](OPERATIONS.md).

## Installation
```bash
graphrt plugin install kpi-analytics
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
graphrt run kpi-analytics/example.yaml --plugins .
```

## Agent policy
All five operations only calculate, so they are tools with effect `read`; no opt-in or allowlist is needed. There is no `api_request`, file access or callback URL.

## License
Apache-2.0

## Errors
| Kind | When | What to do |
|------|------|------------|
| `invalid_input` | A value is not a number, a list is too short or too long, a target is 0, or thresholds are in the wrong order. The message names the field. | Fix what the message names. |
