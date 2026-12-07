# forecast

**Status:** stable · **ToS risk:** none. Local only and deterministic; known series (lines, seasons) forecast exactly and the example ran live on 2026-12-07. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that answers "what will sales (orders, visits, stock use) be
in the next months?" from past numbers. It runs **fully offline**: no account, no network, no secrets. Give it the
past numbers, oldest first; get back the predicted values, a likely range and how accurate the method was on your own
history.

## Features
- **`forecast_series`:** tries four simple, explainable methods (moving average of the last 3, straight-line trend,
  Holt's smoothing for a drifting trend, and trend plus a repeating seasonal pattern) and, with `method: auto`, keeps
  the one with the smallest error when replayed on your last points. Returns `forecast` (`value`, `low`, `high` per
  period), `backtest` (average error and sMAPE %), the methods compared and plain-words `warnings`.

Full reference: [OPERATIONS.md](OPERATIONS.md).

## Limits to know
- It is a statistical extrapolation of the past, not a plan: it cannot know about a promotion, a new competitor or
  Lebaran unless it is in the numbers. With monthly data and a yearly pattern, give `season_length: 12` and at least
  24 months.
- Under 6 points it warns; under 3 it refuses; with too little history to test on, it gives no range.
- The range (`low`/`high`) is a rough 95% band from the replay errors and widens with distance.
- Values are never negative unless you set `non_negative: false`.

## Installation
```bash
graphrt plugin install forecast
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
graphrt run forecast/example.yaml --plugins .
```

## Agent policy
The only operation just calculates, so it is a tool with effect `read`; no opt-in or allowlist is needed. There is no `api_request`, file access or callback URL.

## License
Apache-2.0

## Errors
| Kind | When | What to do |
|------|------|------------|
| `invalid_input` | Fewer than 3 numbers, a value that is not a number, `periods_ahead` out of range, or `seasonal_trend` without two full seasons. The message says which. | Fix what the message names. |
