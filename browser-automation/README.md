# browser-automation

**Status:** experimental · **ToS risk:** medium. Browser automation with clicks, typing and saved logins on allowlisted sites: only a local fixture site with a fake login and real Chromium were run; no live site, no paid calls. See [plugin status](../README.md#plugin-status).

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

This is phase P2 of the [browser-automation spec](../docs/specs/browser-automation.md): the core operations of P1
(allowlist, sessions, stable element targets, limits, agent policy) plus **saved logins**: you log in once, by hand, in a
visible browser, and later runs open the site already logged in. **Not in this version:** the click recorder and a sandbox
declaration; see [Limitations](#limitations). A session without `profile` still starts logged out.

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
- **`close`:** ends the session. Idle, over-long and over-limit sessions end by themselves. A session opened with a
  saved login writes its refreshed cookies back first (`save_profile`, default `true`).
- **`login`** *(node only)*: opens a **visible** Chromium so you can log in by hand and saves the result as a named
  profile, encrypted. See [Saved logins](#saved-logins).
- **`logout`** *(node only)*: deletes a profile's encrypted file.
- **`session_status`:** whether a profile exists, when it was saved, for which domains, and whether its cookies still
  look usable. Starts no browser and contacts no site.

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

## Saved logins
Passwords never go through this plugin: **you** type them, in a visible browser window, once. Later runs reuse the login.

1. **Make an encryption key** and keep it in your secret store (graphrt Desktop's secret setting, a console secret, or
   `--env-file`): `openssl rand -base64 32`, set as `BROWSER_AUTOMATION_SESSION_KEY`. Without it every profile operation
   fails with `setup_required`; there is no plaintext fallback.
2. **Log in once**, on a machine with a screen:
   ```yaml
   - { id: login, type: browser-automation.login, profile: dashboard-tugas, url: "https://tugas.example.com/masuk" }
   - { id: wait, type: human-input, prompt: "Sudah login? Tutup jendela browser, lalu pilih Lanjut." }
   - { id: check, type: browser-automation.session_status, profile: dashboard-tugas }
   ```
   `login` opens the window and returns at once (`status: waiting_for_login`); the window stays open until you **close
   it** (the login is saved then), or until `timeout_seconds` (default 300, at most 900) runs out. A workflow can also
   make the step wait up to `wait_seconds` (at most 60) and get `{saved, cookies, domains}` back. While the window is
   open the plugin does **not** read, record, screenshot or stream the page and never sees what you type; the only thing
   it takes is the browser's cookie jar and localStorage, once, when the window closes.
3. **Use it**, headless, in any later run:
   ```yaml
   - { id: open, type: browser-automation.open, url: "https://tugas.example.com/board", profile: dashboard-tugas }
   # ... steps ...
   - { id: close, type: browser-automation.close, session: "{{#open.data.session#}}" }   # saves refreshed cookies back
   ```

How a profile is kept safe:
- A profile is a **name** (`[a-z0-9-]`, 1 to 40 characters). Workflows contain only that name, never a cookie, token or password.
- The state (Playwright `storageState`: cookies and localStorage; IndexedDB and service workers are not included) is
  written to `BROWSER_AUTOMATION_STATE_DIR` (default `~/.graphrt/browser-automation/profiles`, folder mode 700, file mode
  600) as **AES-256-GCM** with a fresh random nonce per write. The profile name is part of the authenticated data, so a
  file copied to another profile name fails to decrypt. A copy of the folder without the key is useless.
- Writes are atomic (temporary file, then rename). One profile is used by **one session or login window at a time**
  (a lock file; a lock left by a dead process is taken over): a second `open`, `login` or `logout` on it fails with `browser_error`
  ("in use").
- A profile is **bound to the domains on your allowlist when you logged in**. `open` with it on any other host is
  `permission_denied`, and inside such a session the page can only go to hosts that both your current allowlist and the
  profile list. Cookies are scoped to their site by the browser as well.
- robots.txt is checked for anonymous sessions, not for a session that uses your own login (it is you, not a crawler).
  The allowlist, public-host rules, rate limits and action limits all still apply.
- **If the site stops accepting the login** (it redirects to the login page you started `login` from, or a visible
  password field shows up), `open` fails with `session_expired`, ends the session, and keeps the saved file. Run `login`
  again. The plugin never logs in by itself and has no parameter for a password. This check is a heuristic.
- `close` saves the cookies back only when the page does not show a login form, so a logged-out state never replaces a
  good one. A session that ends by itself (idle, time or action limit) saves nothing.
- A login window obeys the same allowlist, egress proxy and page hardening as a session. Windows the page opens (a
  "sign in with ..." popup) are closed, so the sign-in must happen on an allowlisted host. Only one login window exists
  at a time. A window still open when the plugin stops is saved as if you had closed it.
- Closing the window **before** logging in saves a logged-out state over the profile (or nothing, if the browser stored
  nothing); `session_status` shows `last_login.status`.
- Use an account made for automation with the fewest rights the site allows, and read the site's terms first.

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
5. **robots.txt** is respected by default (`BROWSER_AUTOMATION_RESPECT_ROBOTS=1`) for sessions without a saved login.
   You can switch it off for a site you own.
6. **Nothing secret is logged or returned.** The action log is one JSON line per action on stderr (and optionally a mode 600
   audit file) with a fixed field list: time, operation, short session id, profile name, host, path without query, target
   *kind*, outcome and duration; for `type` only `text_length`. Typed text, field names, accessible names, query strings,
   cookies and the key are never logged. Result URLs have no query string. Cookies, localStorage and the key never appear
   in a result or an error; `session_status` returns counts, domain names and dates only. Saved logins are stored
   encrypted ([Saved logins](#saved-logins)).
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
- For `login`: a desktop session (a screen) on the machine the plugin runs on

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
- **Agent tools:** every operation except `login` and `logout` is a tool (`browser-automation/open` and so on). Agents need
  `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1` for `click`, `type`, `press` and `select` (see [Agent policy](#credentials-scopes-pricing-and-agent-policy)).

## Configuration
| Env var | Required | Default | Description |
|---------|----------|---------|-------------|
| `BROWSER_AUTOMATION_ALLOWED_DOMAINS` | **yes** | *(empty: everything refused)* | Comma-separated exact hosts or `*.example.com` (subdomains only). `*` and `*.com` are refused |
| `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT` | no | off | `1` lets an agent call `click`, `type`, `press` and `select`; nodes are unaffected |
| `BROWSER_AUTOMATION_SESSION_KEY` | for saved logins | *(unset)* | **Secret.** 32 random bytes as base64 (`openssl rand -base64 32`); encrypts the profile files. Keep it in the secret store, not in a workflow |
| `BROWSER_AUTOMATION_STATE_DIR` | no | `~/.graphrt/browser-automation/profiles` | Folder with the encrypted profile files (created with mode 700; files 600) |
| `BROWSER_AUTOMATION_TOOL_PROFILES` | no | *(none)* | Comma-separated profile names an **agent** may use (`open` with `profile`, `session_status`); nodes may use any profile |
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
- **Credentials:** there is no API key. Saved logins need one secret you make yourself, `BROWSER_AUTOMATION_SESSION_KEY`
  (`openssl rand -base64 32`), which only encrypts the profile files. The plugin never stores or accepts a password:
  you type it into the login window. Cookies live only inside the encrypted profile files.
- **Scopes:** none.
- **Pricing:** free. It runs a local Chromium and makes no paid API calls; you pay only for the bandwidth and CPU of the
  machine it runs on.
- **Agent policy:**

| Operation | Node | Agent tool |
|-----------|------|-----------|
| `snapshot`, `wait_for`, `extract`, `screenshot`, `close` | free | free (tool effect `read`). The allowlist still applies |
| `open` without `profile` | free | free (tool effect `read`) |
| `open` **with** `profile` | free | only profiles listed in `BROWSER_AUTOMATION_TOOL_PROFILES` (none by default); tool effects `read` and `write`, since it carries your identity |
| `session_status` | free | only for profiles listed in `BROWSER_AUTOMATION_TOOL_PROFILES` (stricter than a plain read: it names the sites you are logged in to) |
| `login`, `logout` | free | **node only**: never offered to an agent |
| `click`, `type`, `press`, `select` | free | needs `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1`, and counts as `write` **and** `send`: graphrt 1.0 asks a person before the agent runs them unless the workflow lists them in `auto_approve` |
| `evaluate`, uploads, downloads, headers and cookies | do not exist | do not exist |

A single click can send a form, post a message or delete data, which is why even with the opt-in an agent should only be
given pages and domains where that is acceptable. This is stricter than what `npm run check` enforces, on purpose.

## Errors
| Kind | When |
|------|------|
| `session_expired` | The site no longer accepts the saved login (not retryable: run `login` again) |
| `invalid_input` | A bad profile name, bad URL or scheme, credentials in the URL, a file download, a bad target, key, field spec or env value |
| `permission_denied` | Host not on the allowlist (or none configured), internal host, robots.txt disallow, a refused redirect or popup, an agent tool without the opt-in, a file input or password field |
| `not_found` | The target matched no element within `timeout_seconds`, the host does not resolve, or the profile does not exist yet |
| `ambiguous_target` | The target matched several elements and no `nth` was given |
| `stale_ref` | The element behind a `ref` is gone or changed (nothing was done) |
| `session_lost` | The session is unknown or ended (closed, idle, time limit, limit, 429); start again from `open` |
| `limit_reached` | Too many actions, sessions or navigations, or a login window is already open; the message names the setting |
| `challenge_detected` | A CAPTCHA or bot-verification page; the plugin never solves or avoids these |
| `rate_limited` | The site answered 429; the session is closed |
| `timeout` | A wait or action did not finish (a failed write says the outcome is unknown and is never retried) |
| `network_error` | Connection refused, reset, TLS failure (retryable) |
| `setup_required` | Playwright or Chromium is not installed, or `BROWSER_AUTOMATION_SESSION_KEY` is missing or not 32 base64 bytes |
| `browser_error` | Chromium failed or a page step failed unexpectedly; a profile is in use, cannot be decrypted (wrong key or damaged file), or `login` has no display |
| `cancelled` | The run was cancelled |

HTTP error statuses (404, 500, …) are not errors by themselves: `open` returns the page with its `status`.

## Limitations
- **Saved logins are cookies and localStorage only.** Sites that keep the session in IndexedDB or a service worker do not
  work yet. The plugin never types a password and cannot sign in again by itself; "still logged in" is a heuristic.
- **`login` needs a screen.** On a headless server it fails with `browser_error`; log in on a desktop of that machine.
  A "sign in with ..." popup is closed, so the sign-in page must be on an allowlisted host. The click recorder is phase P3.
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
npm run test:e2e                                    # real Chromium against local fixture sites (needs `npx playwright install chromium`)
```
The end-to-end tests serve a fake task dashboard from `test/fixtures/site.mjs` on 127.0.0.1 (the allowlisted origin), a
second origin on 127.0.0.2 (public but **not** allowlisted) and an `::1` server that stands for an internal target; they
make 127.0.0.x "public" through the `allowedTestHosts` dependency, which exists only for tests and is never read from the
environment. The saved-login tests (`test/e2e-profiles.test.mjs`) use a fake login page on that site; a script plays the
person in the login window (headless Chromium stands in for the visible one) and then every output is searched for the fake
password, cookie and localStorage values. They run no paid calls and touch no real site.
- `lib/allowlist.mjs`, `lib/target.mjs` and `lib/navigation-policy.mjs` hold the pure rules.
- `lib/profile-crypto.mjs`, `lib/profile-store.mjs` and `lib/profile-lock.mjs` are the encrypted profile files and their
  locks; `lib/login-manager.mjs` is the login window.
- `lib/session-manager.mjs` owns sessions, limits and the network layers; `lib/page-scripts.mjs` holds the fixed in-page
  functions (run in an isolated world by `lib/page-reader.mjs`).
- `lib/address-policy.mjs`, `lib/egress-proxy.mjs`, `lib/request-guard.mjs`, `lib/url-policy.mjs`, `lib/page-hardening.mjs`,
  `lib/live-view.mjs`, `lib/slot-limiter.mjs`, `lib/robots-checker.mjs`, `lib/robots.mjs` and `lib/wildcard.mjs` are copies
  of `shared/optional/lib/`, shared with `web-browser`; edit them there.

## Changelog
All notable changes to this plugin. Versions match the `browser-automation-v<version>` tags and GitHub Releases.

### [Unreleased]
Manifest version 0.1.0-experimental.2, not released yet.

#### Added
- Phase P2, saved logins: `login` and `logout` (node only) and `session_status`; `open` takes `profile`, `close` takes `save_profile`. Profiles are Playwright `storageState` encrypted with AES-256-GCM under `BROWSER_AUTOMATION_SESSION_KEY`, bound to the domains allowlisted at login, locked per profile, and written atomically. New settings `BROWSER_AUTOMATION_SESSION_KEY`, `BROWSER_AUTOMATION_STATE_DIR` and `BROWSER_AUTOMATION_TOOL_PROFILES`; new error kind `session_expired`; `graphrt-settings.json`.
- First version (phase P1): `open`, `snapshot`, `click`, `type`, `press`, `select`, `wait_for`, `extract`, `screenshot` and `close`, with the domain allowlist, sessions and limits, element targets and refs, the action log and the agent policy.

## License
Apache-2.0
