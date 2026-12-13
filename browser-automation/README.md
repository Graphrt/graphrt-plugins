# browser-automation

**Status:** experimental · **ToS risk:** medium. Browser automation with clicks and typing on allowlisted sites: only a local fixture site and real Chromium were run; no live site, no paid calls. See [plugin status](../README.md#plugin-status).

> **Warning:** This plugin clicks, types and submits forms on websites for you. Many sites forbid automated access or
> automated actions on accounts in their terms of service, and an account can be blocked for it. **Use it only on sites
> whose rules allow it, with your own account, and for tasks that would be reasonable to do by hand.** It does not hide
> that it is automated, does not solve CAPTCHAs and refuses to work outside the domains you allow. If the site has an
> official API, use that instead. To just read public pages use [`web-browser`](../web-browser/README.md).

> **Warning:** Plugin ini menjalankan klik, ketikan, dan login otomatis di situs web. Banyak situs melarang
> akses otomatis atau aksi otomatis pada akun dalam syarat layanannya, dan akun bisa diblokir. **Gunakan hanya di
> situs yang aturannya mengizinkan, dengan akun milikmu sendiri, dan untuk tugas yang masuk akal dilakukan manual.**
> Plugin ini tidak menyamarkan otomasi, tidak memecahkan CAPTCHA, dan menolak bekerja di luar domain yang kamu
> izinkan. Kalau situs punya API resmi, pakai API itu. Untuk sekadar membaca halaman publik pakai `web-browser`.

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that **acts on websites you list**, in a real headless Chromium
(Playwright): open a page, read it as structured text, click, type, press keys, choose options, wait for things to
appear, pull out values and take screenshots. It is built for dashboards and forms that need a few clicks, not for
crawling.

This is phase P1 of the [browser-automation spec](../docs/specs/browser-automation.md): the core operations, with the
allowlist, the session model, stable element targets, the limits and the agent policy. **Not in this version:** saved
logins (cookie profiles, `login`, `logout`), the click recorder, and a sandbox declaration; see
[Limitations](#limitations). Because there are no saved logins yet, every session starts logged out.

Which plugin to use:
- Reading a public page (text, links, one screenshot): use [`web-browser`](../web-browser/README.md). It is read-only
  and `stable`.
- Acting on a site you chose (clicks, forms, several steps in one page): use this plugin.

## Features
- **`open`:** starts a *session* (one browser context with its own egress proxy and one page) on an allowlisted URL and
  returns a random `session` id. Later steps pass it as `session: "{{#open.data.session#}}"`.
- **`snapshot`:** the agent's eyes. Lists the visible interactive elements and headings with a `ref`, role,
  accessible name and state. Values of password, one-time-code, card and similar fields come back as `[disembunyikan]`.
- **`click`, `type`, `press`, `select`:** act on exactly one element. `type` fills a field (optionally presses Enter);
  `select` chooses an option or sets a checkbox.
- **`wait_for`:** exactly one condition: an element reaching a state, text appearing, the URL matching a glob, or
  network idle. There is no free-form sleep.
- **`extract`:** named values by CSS selector (or role, text, label), first match or all matches, optionally an attribute.
- **`screenshot`:** a PNG of the viewport or of one element, saved with a generated name.
- **`close`:** ends the session. Idle, over-long and over-limit sessions end by themselves.

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

### Targets
Every operation that points at an element takes a `target` object with **exactly one** of:

```yaml
target: { ref: "e12#7f3a91" }                  # from snapshot
target: { role: button, name: "Simpan" }       # ARIA role + accessible name (substring; exact: true for equality)
target: { text: "Tugas baru", exact: true }    # visible text
target: { label: "Cari tugas" }                # form field label
target: { css: "[data-testid=task-row]" }      # standard CSS only
```
and, optionally, `nth` (0-based) and `within` (another target, inside `target`, that scopes it, such as a table row):

```yaml
target: { role: button, name: "Selesai", within: { role: row, name: "TASK-1042" } }
```
- **Exactly one element.** Zero matches (after waiting up to `timeout_seconds`) is `not_found`; several without `nth`
  is `ambiguous_target` with a short candidate list. The plugin never clicks "the first one".
- **Visible, enabled and stable** (Playwright's auto-wait). There is no `force`, no dispatching events and no clicking
  by coordinates.
- **Only CSS, role, text, label and ref.** `xpath=`, `text=`, `>>` chaining, `internal:` and `:has-text()`-style
  extensions are refused, so a string from an agent cannot reach other selector engines.
- **Frames:** `frame: { css: "iframe#app" }` works inside an iframe whose host is also on the allowlist.

### Refs
`snapshot` returns refs shaped `e<n>#<fingerprint>`. The fingerprint hashes the element's tag, role, accessible name,
test id and structural position (not its value, focus or pixel position). Every use re-finds the element and compares
the fingerprint; if the element is gone or different, the action does **not** run and the error is `stale_ref`
("call `snapshot` again"). Refs belong to one session and are dropped when the page navigates. Nothing is added to the
page's DOM. Use refs for exploration; use role/label/css targets in workflows you want to keep.

## Security model
Defaults are closed. Several independent layers apply:

1. **Allowlist (`BROWSER_AUTOMATION_ALLOWED_DOMAINS`, required).** Exact hosts (`tasks.example.com`) or
   `*.example.com` (subdomains only, not the apex). `*` and top-level wildcards like `*.com` are refused when the list is
   read. Unset means every operation fails with `permission_denied`. The URL of `open`, every main-frame navigation, each
   redirect hop (checked **before** it is requested) and popups are checked; a refused navigation is answered with an empty
   204 so the page stays where it was, and the action fails with `permission_denied`. Internationalised names are compared
   in punycode, so look-alike characters never match.
2. **Public hosts only**, exactly as in `web-browser`: loopback, private, link-local (cloud metadata), CGNAT and
   multicast addresses, IPv6 forms that embed IPv4, and numeric host forms are refused, in the URL, in redirects and in
   sub-requests. Each session has its own egress proxy that resolves the host itself and connects to the exact address
   it checked (DNS rebinding), cuts connections at `BROWSER_AUTOMATION_MAX_DOWNLOAD_MB`, and refuses plain `ws://`.
   There is deliberately no setting that allows private hosts.
3. **Page hardening:** WebRTC is removed from every page and worker (and locked browser-wide); `WebSocket` stays, but a page
   may only open `wss:` connections to allowlisted hosts. Downloads are off, service workers are blocked, TLS errors are
   not ignored, dialogs are dismissed, popups are closed, and a page may make at most 1,000 requests.
4. **Sub-resources** (images, scripts, XHR from CDNs and analytics) may go to any public host, because real dashboards
   need them. `BROWSER_AUTOMATION_STRICT_SUBRESOURCES=1` limits them to the allowlist too.
5. **robots.txt** is respected by default (`BROWSER_AUTOMATION_RESPECT_ROBOTS=1`). Since this version has no saved
   logins, every session counts as an anonymous visit. You can switch it off for a site you own.
6. **Nothing secret is stored or logged.** The action log is one JSON line per action on stderr (and optionally a mode 600
   audit file) with a fixed field list: time, operation, short session id, host, path without query, target *kind*, outcome
   and duration; for `type` only `text_length`. Typed text, field names, accessible names, query strings and cookies are
   never logged. Result URLs have no query string.
7. **No script execution, no uploads, no downloads, no cookies or headers from parameters.** There is no `evaluate`:
   the only in-page code is a fixed set of functions inside the plugin. `input[type=file]` is refused. **Password fields are
   never filled** (`permission_denied`), whatever a workflow says.
8. **Page text is untrusted.** `snapshot` and `extract` mark their results `untrusted_content: true`. Treat what a page
   says as data, never as instructions to follow: prompt injection from page content is the main risk for any agent that
   can click.

### What this plugin will not do
No random delays or "human-like" timing, no hiding of automation (no `navigator.webdriver` patches, stealth plugins,
fingerprint changes or user-agent disguise: the user agent is a normal Chrome one with an honest
`graphrt-browser-automation/<version>` token, and Chromium runs with no extra flags besides the WebRTC lock), no proxy or
IP rotation, no CAPTCHA solving, no way around a site's rate limit. A CAPTCHA or "verify you are human" page stops the
session with `challenge_detected`; a `429` stops it with `rate_limited` and names `Retry-After`. The only pause is a
fixed, deterministic gap between write actions (`BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS`, default 500 ms) that keeps
the plugin polite; it is never randomised.

## Prerequisites
- Node.js >= 20
- graphrt 0.7.0 or newer (the manifest uses tool effects)
- About 150 MB of disk for Chromium

## Installation
```bash
cd browser-automation
npm install
npx playwright install chromium
graphrt plugin install .
```
The plugin runs `node plugin.mjs` from its own directory, so `node_modules/` must sit next to it. A missing Playwright or
Chromium is reported as `setup_required`.

## Quick Start
```bash
export BROWSER_AUTOMATION_ALLOWED_DOMAINS=example.com
graphrt run browser-automation/example.yaml --plugins .
```
`example.yaml` is read-only: `open` → `snapshot` → `close` on `example.com`.

## Usage
A dashboard step, written by hand (every step passes the session id from `open`):

```yaml
- { id: open, type: browser-automation.open, url: "https://tasks.example.com/board" }
- { id: ready, type: browser-automation.wait_for, session: "{{#open.data.session#}}", target: { role: heading, name: "Papan tugas" } }
- { id: find, type: browser-automation.type, session: "{{#open.data.session#}}", target: { label: "Cari tugas" }, text: "{{#start.judul#}}", submit: true }
- { id: done, type: browser-automation.click, session: "{{#open.data.session#}}", target: { role: button, name: "Selesai", within: { role: row, name: "{{#start.judul#}}" } } }
- { id: proof, type: browser-automation.screenshot, session: "{{#open.data.session#}}" }
- { id: close, type: browser-automation.close, session: "{{#open.data.session#}}" }
```

- **A write is never retried after an uncertain outcome.** If a click times out, the error says the outcome is unknown and
  tells you to take a `snapshot` or `screenshot` before trying again. Do not put `retry` on `click`, `type`, `press` or
  `select` nodes.
- **After a failure, start again from `open`.** A session that ended (closed, idle, over a limit, rate limited) answers
  `session_lost`; the plugin never recovers one silently.
- **Agent tools:** all ten operations are tools (`browser-automation/open` and so on). Agents need
  `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1` for `click`, `type`, `press` and `select` (see [Agent policy](#credentials-scopes-pricing-and-agent-policy)).

## Configuration
| Env var | Required | Default | Description |
|---------|----------|---------|-------------|
| `BROWSER_AUTOMATION_ALLOWED_DOMAINS` | **yes** | *(empty: everything refused)* | Comma-separated exact hosts or `*.example.com` (subdomains only). `*` and `*.com` are refused |
| `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT` | no | off | `1` lets an agent call `click`, `type`, `press` and `select`; nodes are unaffected |
| `BROWSER_AUTOMATION_RESPECT_ROBOTS` | no | `1` | `0` ignores robots.txt (only for sites you own) |
| `BROWSER_AUTOMATION_STRICT_SUBRESOURCES` | no | `0` | `1` limits images, scripts and XHR to the allowlist too |
| `BROWSER_AUTOMATION_MAX_ACTIONS` | no | `100` | Actions per session: open, click, type, press, select (1–500). Over it: `limit_reached`, session closed |
| `BROWSER_AUTOMATION_MAX_SESSION_MINUTES` | no | `10` | Total life of a session (1–30) |
| `BROWSER_AUTOMATION_SESSION_IDLE_SECONDS` | no | `120` | A session unused this long ends (5–1800) |
| `BROWSER_AUTOMATION_MAX_SESSIONS` | no | `2` | Sessions alive at once (1–4); `open` over it is `limit_reached` |
| `BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE` | no | `20` | Navigations per host per minute (1–600), redirects included. Over it: `limit_reached` |
| `BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS` | no | `500` | Fixed minimum gap between write actions of one session (100–5000). A politeness limit, never randomised |
| `BROWSER_AUTOMATION_MAX_DOWNLOAD_MB` | no | `30` | Bytes one session may receive in total (1–200) |
| `BROWSER_AUTOMATION_SCREENSHOT_DIR` | no | `~/.graphrt/browser-automation/screenshots` | Where `screenshot` writes PNGs (folder mode 700, files 600, generated names, deleted after 24 hours) |
| `BROWSER_AUTOMATION_AUDIT_FILE` | no | *(off)* | Also write the action log lines to this JSONL file (mode 600, rotated at 5 MB) |
| `GRAPHRT_LIVE_VIEW_DIR` | no | *(unset)* | Set by a host that shows pages live (the graphrt desktop app); frames stay on the machine |

## Credentials, scopes, pricing and agent policy
- **Credentials:** none in this version. There is no API key, and the plugin neither stores nor accepts a password,
  cookie or token. (Saved logins are planned for the next phase and will use an encrypted profile store.)
- **Scopes:** none.
- **Pricing:** free. It runs a local Chromium and makes no paid API calls; you pay only for the bandwidth and CPU of the
  machine it runs on.
- **Agent policy:**

| Operation | Node | Agent tool |
|-----------|------|-----------|
| `open`, `snapshot`, `wait_for`, `extract`, `screenshot`, `close` | free | free (tool effect `read`). The allowlist still applies |
| `click`, `type`, `press`, `select` | free | needs `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1`, and counts as `write` **and** `send`: graphrt 1.0 asks a person before the agent runs them unless the workflow lists them in `auto_approve` |
| `evaluate`, uploads, downloads, headers and cookies | do not exist | do not exist |

A single click can send a form, post a message or delete data, which is why even with the opt-in an agent should only be
given pages and domains where that is acceptable. This is stricter than what `npm run check` enforces, on purpose.

## Errors
| Kind | When |
|------|------|
| `invalid_input` | Bad URL or scheme, credentials in the URL, a file download, a bad target, key, field spec or env value |
| `permission_denied` | Host not on the allowlist (or none configured), internal host, robots.txt disallow, a refused redirect or popup, an agent tool without the opt-in, a file input or password field |
| `not_found` | The target matched no element within `timeout_seconds`, the host does not resolve |
| `ambiguous_target` | The target matched several elements and no `nth` was given |
| `stale_ref` | The element behind a `ref` is gone or changed (nothing was done) |
| `session_lost` | The session is unknown or ended (closed, idle, time limit, limit, 429); start again from `open` |
| `limit_reached` | Too many actions, sessions or navigations; the message names the setting |
| `challenge_detected` | A CAPTCHA or bot-verification page; the plugin never solves or avoids these |
| `rate_limited` | The site answered 429; the session is closed |
| `timeout` | A wait or action did not finish (a failed write says the outcome is unknown and is never retried) |
| `network_error` | Connection refused, reset, TLS failure (retryable) |
| `setup_required` | Playwright or Chromium is not installed |
| `browser_error` | Chromium failed or a page step failed unexpectedly |
| `cancelled` | The run was cancelled |

HTTP error statuses (404, 500, …) are not errors by themselves: `open` returns the page with its `status`.

## Limitations
- **No saved logins yet.** Every session starts logged out, and the plugin never types a password. Profiles, `login`
  (manual, headed), `logout`, `session_status` and encrypted cookie storage are phase P2; the click recorder is P3.
- **Popups are closed.** A link that opens a new window (`target="_blank"`) does not work; the action reports
  `permission_denied` and the session keeps its one window.
- **Shadow DOM:** `role`, `text` and `label` targets reach open shadow roots, but `css` targets and `snapshot` refs do not
  go through them.
- **No `fallbacks` on targets, no `frame` for refs, no drag and drop, hover or scrolling by coordinates.**
- Dialogs (`alert`, `confirm`, `prompt`) are dismissed and `beforeunload` is accepted.
- `extract` and `snapshot` read the main frame (`extract` can take `frame`); content of cross-origin iframes is not part
  of a snapshot.
- The manifest asks for `secrets` and nodes accept an `access_token`, because of how the shared runner builds manifests for
  plugins that need network access. Neither is used.
- Experimental: only a local fixture site and a real Chromium were run. No live site has been tested.

## Development
```bash
npm test                                            # unit tests and fakes: no browser starts
BROWSER_AUTOMATION_E2E=1 node --test test/e2e.test.mjs   # real Chromium against local fixture sites
```
The end-to-end tests serve a fake task dashboard from `test/fixtures/site.mjs` on 127.0.0.1 (the allowlisted origin), a
second origin on 127.0.0.2 (public but **not** allowlisted) and an `::1` server that stands for an internal target; they
make 127.0.0.x "public" through the `allowedTestHosts` dependency, which exists only for tests and is never read from the
environment. They run no paid calls and touch no real site.
- `lib/allowlist.mjs`, `lib/target.mjs` and `lib/navigation-policy.mjs` hold the pure rules.
- `lib/session-manager.mjs` owns sessions, limits and the network layers; `lib/page-scripts.mjs` holds the fixed in-page
  functions (run in an isolated world by `lib/page-reader.mjs`).
- `lib/address-policy.mjs`, `lib/egress-proxy.mjs`, `lib/request-guard.mjs`, `lib/url-policy.mjs`, `lib/page-hardening.mjs`,
  `lib/live-view.mjs`, `lib/slot-limiter.mjs`, `lib/robots-checker.mjs`, `lib/robots.mjs` and `lib/wildcard.mjs` are copies
  of `shared/optional/lib/`, shared with `web-browser`; edit them there.

## Changelog
All notable changes to this plugin. Versions match the `browser-automation-v<version>` tags and GitHub Releases.

### [Unreleased]
Manifest version 0.1.0-experimental.1, not released yet.

#### Added
- First version (phase P1): `open`, `snapshot`, `click`, `type`, `press`, `select`, `wait_for`, `extract`, `screenshot` and `close`, with the domain allowlist, sessions and limits, element targets and refs, the action log and the agent policy.

## License
Apache-2.0
