# google-maps-scraper

**Status:** experimental · **ToS risk:** high. Scrapes Google Maps with a headless browser: works live (PR #1), but against Google's terms and breaks when the Maps UI changes. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that searches Google Maps with a headless
Chromium browser (Playwright) and returns business phone numbers, addresses, websites and ratings.
Free: no API key or paid service.

> **Warning:** unofficial: scraping Google Maps breaks Google's Terms of Service, and the Maps terms forbid using
> Maps content to build business-listing or telemarketing lists. Google can block or suspend the account or IP.
> Heavy use triggers a CAPTCHA (the node fails with `blocked`), and the selectors break whenever Google changes the
> Maps UI. Keep volumes low. Prefer the official Places API through the
> [`google-maps-platform`](../google-maps-platform/) plugin. See [docs/tos-audit.md](../docs/tos-audit.md#google-maps-scraper).

## Features
- `google-maps-scraper.search` node: query → `results`, `phones`, `count`
- `google-maps-scraper/search_places` tool for `tool` and `agent` nodes
- Scrolls the result list up to `max_results` (1–100); handles searches that open a single place
- Per-place progress events, cancellation, clear errors (`invalid_input`, `blocked`, `timeout`, `setup_required`)
- Safety limits: the browser only visits Google domains, one search at a time, searches at least 5 s apart, and a 10 minute pause after Google shows a CAPTCHA

## Prerequisites
- Node.js >= 20 (Playwright 1.65.1 needs it)
- graphrt with plugin support
- About 150 MB of disk for Chromium

## Installation
```bash
cd google-maps-scraper
npm install
npx playwright install chromium
graphrt plugin install .
```
The plugin runs `node plugin.mjs` from its own directory, so `node_modules/` must sit next to it.
If you install it from git, run the two `npm`/`npx` commands inside the installed copy
(`~/.graphrt/plugins/google-maps-scraper`).

## Quick Start
```bash
graphrt run google-maps-scraper/example.yaml --plugins . --input query="bengkel motor Bandung"
# Found 5 places. Phones: ["081222888397", ...]
```

## Usage
```yaml
- id: search
  type: google-maps-scraper.search
  query: "{{#start.query#}}"
  max_results: 20
```
Then use `{{#search.phones#}}`, `{{#search.results#}}` or `{{#search.count#}}`.

## Configuration
| Field | Type | Default | Description |
|-------|------|---------|-------------|
| `query` | string | (required) | What to search for, e.g. `kopi Bandung` (up to 200 characters) |
| `max_results` | integer | `20` | Maximum places to return (1–100) |
| `language` | string | `id` | Google Maps interface language (`id`, `en`, `pt-BR`, …) |
| `headless` | boolean | `true` | Set `false` to watch the browser (`"true"`/`"false"` as text also work) |

Outputs:
- `results`: `array[object]` of `{name, phone, address, website, website_label, rating, maps_url}`. Fields are `null` when missing.
  `website` is the full link from the place page (falls back to the visible label); `website_label` is the label as shown.
  A search Google Maps finds nothing for returns an empty list (logged to stderr) instead of failing.
- `phones`: `array[string]` of unique phone numbers, digits only with an optional leading `+`.
- `count`: integer.
- `skipped`: integer, places Maps listed but whose details could not be read (they are left out, not guessed).
- `warnings`: `array[string]`, short notes about what was skipped; empty when nothing was.

A search whose page never loads fails with `timeout` instead of returning an empty list; only a real "no results" page returns `count: 0`.

Timing: about 1.5–2 s per place (a 0.7 s pause between places is built in). Node timeout is 5 minutes and one search runs at a time; a second search waits until 5 s after the previous one started.
Cancelling a run closes the browser immediately. Both the node and the tool (`google-maps-scraper/search_places`) stop themselves after 290 s with `cancelled`, so a browser never outlives the host's timeout.
The tool is classified `read` (public data only, nothing is sent or written), so on graphrt 0.7.0 or newer the manifest declares `min_graphrt_version` 0.7.0.
`max_results` may be a number or a whole-number string (e.g. from `{{#start.n#}}`).

Live view: when the host sets `GRAPHRT_LIVE_VIEW_DIR` (an absolute folder; the graphrt desktop app does), the page's
screen is written there as a small JPEG (max 960×720, quality 60, about 6 per second) while the search runs, so the
host can show it live, and deleted when the search ends. Frames stay on the machine and are never logged. Unset: no frames.

## Errors
| Kind | When |
|------|------|
| `invalid_input` | Bad config |
| `blocked` | Google served its `/sorry/` page or a CAPTCHA form (retryable after ~10 min). New searches are refused for 10 minutes after this, to avoid a longer block |
| `timeout` | The results page did not load within 30 s (slow network or Maps changed); retryable |
| `setup_required` | Chromium is not installed: run `npx playwright install chromium` |
| `browser_error` | Browser failed to start for another reason |
| `cancelled` | The run was cancelled |

## Development
```bash
npm test   # unit tests for the pure helpers (parsing, validation, URL guard, rate guard); no browser, no network
```
Code layout: `lib/parse.mjs` (pure helpers), `lib/rate-guard.mjs` (pacing, CAPTCHA cooldown), `lib/scraper.mjs` (Playwright), `plugin.mjs` (protocol wiring),
`graphrt-plugin.mjs` (vendored graphrt JS SDK).

## Changelog
All notable changes to this plugin. Versions match the `google-maps-scraper-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [0.3.1-experimental.1] - Unreleased

#### Changed
- Held back from production: this plugin is `experimental` (unofficial access, scraping or unverified signing), so it is released as a pre-release (beta channel) only. Earlier 0.x versions are withdrawn from the marketplace's stable channel; copies already installed keep working.

### [0.3.0] - Unreleased

#### Changed
- Audit fixes (see the pull request). The plugin stays **experimental** and below 1.0: it is not offered as a production release because of its terms-of-service or verification risk (see the status line above).

### [Unreleased]
Manifest version 0.2.2, not released yet.

#### Changed
- Playwright is pinned to 1.65.1 (was `^1.49.0`); Node 20 or newer is required, as Playwright needs it.
- One search at a time (was 2), searches start at least 5 s apart, 0.7 s pause between places, and searches are refused for 10 minutes after a CAPTCHA.
- A page that never loads is a retryable `timeout` error, not an empty result. The node now stops itself after 290 s like the tool.
- `headless` accepts `"true"`/`"false"` text, `null` means default, `query` is limited to 200 characters and control characters are removed.

#### Added
- Outputs `skipped` and `warnings` say when places were left out.
- The browser only follows Google domains; place links pointing elsewhere are ignored and other navigations are aborted.
- The tool declares the `read` effect (`min_graphrt_version` 0.7.0).

#### Fixed
- Windows: live view no longer turns off for a page when a viewer has the frame open while a new one is written (the rename over it fails with EPERM for a moment). The rename is tried again, and a frame that still cannot be placed is skipped and written at the next interval (#116).

### [0.2.1] - 2026-11-19

#### Changed
- Live view frames are written about 6 times a second (was twice) at up to 960x720, JPEG quality 60 (was 640x480, quality 50) (#50).

### [0.2.0] - 2026-11-19

#### Added
- Live view: when the host sets `GRAPHRT_LIVE_VIEW_DIR` to an absolute folder, the latest frame of each browser page is written there and deleted when the page closes. Unset, there are no frames and no overhead (#34).

### [0.1.0] - 2026-11-18

#### Added
- First release.

## License
Apache-2.0
