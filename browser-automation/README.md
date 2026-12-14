# browser-automation

**Status:** experimental · **ToS risk:** medium. Browser automation with clicks, typing, saved logins and a click recorder on allowlisted sites: only a local fixture site with a fake login and real Chromium were run; no live site, no paid calls. See [plugin status](../README.md#plugin-status).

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

This is phase P5 of the [browser-automation spec](../docs/specs/browser-automation.md): the core operations of P1
(allowlist, sessions, stable element targets, limits, agent policy), **saved logins** (P2: you log in once, by hand, in a
visible browser, and later runs open the site already logged in), the **click recorder** (P3: do a task once in a visible
window and get it back as a workflow you can edit and run) and, since P5, a **real pause** for the recorder and a **test run
you can watch** (`open` with `headed` and `highlight`). The graphrt Desktop screens for the recorder are built in the Desktop
app, not here. The plugin stays `experimental`; see [Limitations](#limitations) and
[Running under graphrt's plugin sandbox](#running-under-graphrts-plugin-sandbox). A session without `profile` still starts logged out.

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
- **`goto`, `scroll`, `drag`:** move around a flow. `goto` navigates the session to another page (the same allowlist, public-host, robots.txt and navigation-rate rules as `open`).
  `scroll` brings one element into view (what makes an "element visible" analytics event fire) or scrolls the page (`down`, `up`, `top`, `bottom`, optionally `pixels`).
  `drag` presses the mouse on one element and moves it onto another element (`to`) or by an `offset` in pixels, for sliders and swipes on a carousel. As an agent tool `drag`
  needs `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1`, like `click`; `goto` counts as `open` and `scroll` as a read.
- **`wait_for`:** exactly one condition: an element reaching a state, text appearing, the URL matching a glob (`**/dashboard*`: in a URL
  glob `*` stops at `/`, `**` does not), network idle, or a recorded `request` (see [Checking analytics events](#checking-analytics-events)).
  There is no free-form sleep.
- **`extract`:** named values by CSS selector (or role, text, label), first match or all matches, optionally an attribute.
- **`screenshot`:** a PNG of the viewport or of one element, saved with a generated name.
- **`network_log`:** a read-only summary of the requests the session made to the hosts `open` was told to record
  (`capture_network`), with Google Analytics 4 calls parsed into events. For QA: did `purchase` really leave the page, with the
  right parameters? See [Checking analytics events](#checking-analytics-events).
- **`close`:** ends the session. Idle, over-long and over-limit sessions end by themselves. A session opened with a
  saved login writes its refreshed cookies back first (`save_profile`, default `true`).
- **`login`** *(node only)*: opens a **visible** Chromium so you can log in by hand and saves the result as a named
  profile, encrypted. See [Saved logins](#saved-logins).
- **`logout`** *(node only)*: deletes a profile's encrypted file.
- **`session_status`:** whether a profile exists, when it was saved, for which domains, and whether its cookies still
  look usable. Starts no browser and contacts no site.
- **`record_start`, `record_status`, `record_pause`, `record_resume`, `record_stop`** *(node only)*: record what you do in a
  visible window and get a workflow. See [Recording clicks](#recording-clicks).
- **`open` with `capture_network`:** starts recording the request summary for `network_log`. Off unless given.
- **`open` with `headed: true` and `highlight: true`** *(node only)*: a test run you can watch. See [Watching a run](#watching-a-run).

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
target: { role: button, name: "Selesai", exact: true, within: { role: row, has_text: "Laporan Q4" } }
```
`has_text` (with `role` or `css` only) keeps the elements whose text contains the string, ignoring case: "the row that
says Laporan Q4". The recorder writes it for rows and cards, which have no accessible name of their own.
- **Exactly one element.** Zero matches (after waiting up to `timeout_seconds`) is `not_found`; several without `nth`
  is `ambiguous_target` with a short candidate list. The plugin never clicks "the first one".
- **Visible, enabled and stable** (Playwright's auto-wait). There is no `force`, no dispatching events and no clicking
  by coordinates.
- **Only CSS, role, text, label and ref.** `xpath=`, `text=`, `>>` chaining, `internal:` and `:has-text()`-style
  extensions are refused, so a string from an agent cannot reach other selector engines.
- **Frames:** `frame: { css: "iframe#app" }` works inside an iframe whose host is also on the allowlist.
- **`fallbacks`:** `click`, `type`, `press`, `select` and `wait_for` take `fallbacks: [target, ...]` (at most two). They are
  tried, in order, **only when `target` matches no element at all**, never when it is ambiguous, and the result says
  `used_fallback: 1` (or 2) so a changed site shows up instead of being quietly patched. The recorder writes them.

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

## Watching a run
`open` takes two more switches for a **test run a person watches** (spec 5.6, "Coba jalankan"):

```yaml
- { id: open, type: browser-automation.open, url: "https://tugas.example.com/board", profile: dashboard-tugas, headed: true, highlight: true }
```
- **`headed: true`** opens the session in a **visible** Chromium window of its own (it needs a screen on the machine that runs the
  plugin; without one `open` fails with `setup_required` and says so) instead of the hidden shared browser. The window is limited
  exactly like a hidden session: the allowlist, the egress proxy, the page hardening, the action and time limits, popups closed. Closing the window
  ends the session (`session_lost`).
- **`highlight: true`** frames the element each `click`, `type`, `press` and `select` is about to act on for a **fixed 400 ms**, so
  the person sees what the run does. Playwright draws the frame as an overlay element on the page, so a page script could notice
  it: use it for a test run you watch, not for unattended runs. A fixed 400 ms is the time to *see*, not a disguise: there is still
  no random delay anywhere. The action log gets `"headed": true` and `"highlight": true` on every line of such a session.
- Both are **node only**: an agent tool that passes them gets `permission_denied`; an agent cannot open a window on your screen.

## Checking analytics events
The plugin deliberately opens no general network traffic and has no `evaluate`. `network_log` opens exactly one narrow thing: a
**filtered summary of outgoing requests**, so the owner can QA Google Analytics after a click flow.

```yaml
- { id: open, type: browser-automation.open, url: "https://shop.example.com/product/1", capture_network: { hosts: ["*.google-analytics.com", "*.googletagmanager.com"] } }
- { id: loaded, type: browser-automation.wait_for, session: "{{#open.data.session#}}", network_idle: true }
- { id: before, type: browser-automation.network_log, session: "{{#open.data.session#}}", max_entries: 1 }   # where the log is now
- { id: click, type: browser-automation.click, session: "{{#open.data.session#}}", target: { role: button, name: "Beli" } }
- { id: settled, type: browser-automation.wait_for, session: "{{#open.data.session#}}", network_idle: true }
- { id: log, type: browser-automation.network_log, session: "{{#open.data.session#}}", cursor: "{{#before.data.cursor#}}", path: "*/g/collect*" }
```
`path` of `network_log` and of `wait_for.request` is a glob on the request path where `*` matches any run of characters, `/` included
(`/g/collect*`, `*/collect`). The `url` of `wait_for` is a different, Playwright glob on the whole page URL, where `*` stops at `/`: write `**/dashboard*`, not `*/dashboard*`.
[`analytics-qa.yaml`](analytics-qa.yaml) is this flow, ready to run, ending in a check whether any event was sent.

**Recording is off unless `open` asks.** `capture_network: {hosts: [...]}` lists the hosts to record (exact names or `*.example.com`,
subdomains only, at most 10; `*` and `*.com` are refused, like the allowlist). A session without it records nothing, and
`network_log` on it fails with `invalid_input`. Listing a host adds no access: it does not open a host the allowlist, the
public-host rules or `BROWSER_AUTOMATION_STRICT_SUBRESOURCES` keep closed; it only says which requests are written down. The
recorder listens from outside the page (Playwright's network events), so a page cannot see it, switch it off or change what it says.

**What is kept** (the last 500 requests per session, in memory, gone when the session ends): method, URL without fragment and
with secrets masked, resource type, `outcome` (`completed`, `failed` or `blocked`), status, start time, duration and frame
(`main` or the iframe's URL without query). Never a response body, a request body (a GA body is parsed into events and dropped), a header or a cookie.

**`network_log` parameters:** `session`; `host` (one exact host or `*.example.com`, which must lie inside the hosts given to `open`,
otherwise `invalid_input`); `path` (glob, `*` matches any run); `cursor` (the `cursor` or `next_cursor` of an earlier call: only what finished after it);
`since` (ISO 8601 time: only requests started at or after it); `max_entries` (1 to 500, default 50, oldest first).
It returns `data.entries`, `data.events`, `data.event_names`, `data.event_counts` (how many events of each name, e.g. `{"page_view": 2}`; `event_names` lists each name once), `data.cursor` (the position right now: take it before a click, pass it after),
`data.count`, `data.matched`, `data.truncated`, `data.in_flight` (requests still running; they appear once they finish),
`data.lost` (entries that left the 500-entry buffer after your `cursor`) and `next_cursor` (set only when `truncated`: pass it to continue).
Entries are in the order the requests *finished*, which keeps a cursor stable.

**Waiting for a request.** `network_idle` returns at once after a client-side route change (a single-page app loads nothing), so it cannot
tell when the tag has sent its event. `wait_for` with `request` waits for the recording itself, the same buffer and cursor as `network_log`:
```yaml
- { id: before, type: browser-automation.network_log, session: "{{#open.data.session#}}", max_entries: 1 }
- { id: click, type: browser-automation.click, session: "{{#open.data.session#}}", target: { role: link, name: "About" } }
- { id: sent, type: browser-automation.wait_for, session: "{{#open.data.session#}}", timeout_seconds: 15, request: { path: "/g/collect*", event_name: page_view, cursor: "{{#before.data.cursor#}}" } }
- { id: log, type: browser-automation.network_log, session: "{{#open.data.session#}}", cursor: "{{#before.data.cursor#}}", path: "*/g/collect*" }
```
`request` keys: `host` (inside the recorded hosts, like the `network_log` filter), `path` (glob), `event_name` (counts only GA4 events of that name; one
request can carry several), `count` (1 to 100, default 1), `cursor` (only requests that finished after it; default `0`, the whole buffer, so
a request from before your click also counts: pass the cursor) and `outcome` (`completed`, `failed` or `blocked`; default any). It counts requests
that **finished**, and succeeds when `count` were seen; it fails with `timeout` (saying how many were seen), and with `invalid_input` when the session was opened without
`capture_network`. It returns `request_matches` and `cursor`. It waits for the first match, not for silence: to check that an event was
**not** sent twice, wait for the first one, then read `network_log` after a moment you choose (`event_counts` shows `{"page_view": 2}`).

**Google Analytics 4.** A `/g/collect` request (also on a first-party or server-side tagging host; GET and POST batches, one event per
line) is parsed into `data.events`: `name` (`en`), `measurement_id` (`tid`), `params` (`ep.*` text, `epn.*` numbers), `user_properties`
(`up.*`, `upn.*`), `engagement_time_ms` (`_et`), `item_count` (`pr1`, `pr2`, ...), and `outcome`, `status` and `reason` of the request that
carried it. So `outcome: blocked` or `failed` means the event did not reach the endpoint. The entry's `ga4` holds the page (`dl`, `dr` without
query string or fragment, `dt`), a few tag fields (`gtm`, language, screen) and `omitted_params`. **The rest is allowlisted, not masked:**
client id `cid`, user id `uid`, IP `uip`, session `sid`, `_p`, consent and campaign fields never come back, only their *names* are listed in
`omitted_params`, and the entry URL has no query string.

**Masking elsewhere.** In any other recorded URL (and in GA event parameters) a value is replaced by `[disembunyikan]` when its **name**
looks like a secret (password, token, secret, key, code, email/mail, session, auth, signature, otp, card, phone, ... the same words as
the snapshot's sensitive fields plus the URL ones) or when the **value** looks like one (an e-mail address, a JWT, a 32+ character
opaque token; a UUID is kept). Opaque tokens and e-mail addresses in the path are masked, `user:password@` is dropped, and values are cut at 200
characters. This is deliberately wide: a parameter such as `coupon_code` is hidden too. A secret that does not look like one (a short
value under an innocent name) is **not** found: record only hosts you mean to look at.

**Blocked requests are listed.** With `BROWSER_AUTOMATION_STRICT_SUBRESOURCES=1` a script or beacon to a host that is not on the allowlist is aborted;
the log lists it as `blocked` with the reason, so you know why the event never left. The same goes for a host the public-host rules refuse, and for
refused navigations. Nothing in the log changes what is allowed.

**Untrusted.** URLs, parameter names and values come from the page: the result is marked `untrusted_content: true`. Treat it as data, never as instructions.

**Agent tools.** `network_log` is read only: it needs no `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT`. An agent may pass `capture_network` to `open`
(the allowlist still decides where the session can go).

## Recording clicks
Do a task once in a visible browser window and get it back as a workflow in YAML that you can edit and run (spec section 5).
Not to be confused with `graphrt run --record`, which records model and tool *calls* for cheap, repeatable tests.

```yaml
- { id: record, type: browser-automation.record_start, name: "Tandai tugas selesai", url: "https://tugas.example.com/board", profile: dashboard-tugas }
- { id: stop, type: browser-automation.record_stop, recording: "{{#record.data.recording#}}", wait_seconds: 85 }
```
[`record.yaml`](record.yaml) is this workflow, ready to run: do the task in the window, then **close the window**; `record_stop` waits for that
(up to `wait_seconds`, at most 85) and returns the workflow at once. If the time runs out first, it ends the recording itself. **Do not put a
`human-input` step between `record_start` and `record_stop`**: `graphrt run` stops the whole run at such a step, and the plugin process, its
window and the recording go with it (`record_stop` would then say `not_found`). For a task longer than 85 seconds chain
`record_status` steps with `wait_seconds` (each waits up to 85 seconds for the window to close and never ends the recording) before `record_stop`. `record_start` opens a **visible** Chromium (it needs a screen) on
an allowlisted page and returns at once with a `recording` id. The recording ends on `record_stop`, when you close the
window, after 30 minutes, or after 500 steps. `record_status` shows the steps so far (`state` is `recording`, `paused` or
`stopped`); `record_pause` and `record_resume` leave things out on purpose (see below); `record_stop` returns `workflow` (the
YAML text), `inputs`, `warnings` and, when `BROWSER_AUTOMATION_RECORDINGS_DIR` is set, the `file` it was also saved to
(folder mode 700, file mode 600, a new name each time). Pass `profile` to start logged in; the window then keeps to that
login's domains, and the recording never writes cookies back to it.

**What is recorded:** only what a person does (events with `isTrusted`), seen by one script in an *isolated world* of the
page. The page cannot read it, cannot call it and cannot invent events: a click the page makes by itself is not a step. Not
recorded at all: mouse movement, scrolling, hovering, the clipboard, network traffic, cookies, headers and screenshots.

| You do | Step |
|--------|------|
| Click | `click` (a click that only focuses a field, ticks a box or opens a drop-down is not a step) |
| Type in a field | one `type` per field with the **final** value; typing then Enter is `type` with `submit: true` |
| Enter, Tab, Escape, or a key with Ctrl, Alt or Meta | `press` (ordinary characters are not) |
| Choose an option or tick a box | `select` (the last choice in the same field wins) |
| Type an address, go back or forward | `close` the session, then a new `open` (a warning says so for back and forward) |
| A click that loads another page | no step; the next step with a target is preceded by `wait_for` on that same element |

**Sensitive values are never kept.** For a password, a one-time code, a card number, anything with `autocomplete` such as
`one-time-code` or `cc-*`, and fields whose name, id, label or placeholder match patterns like `pass`, `otp`, `token`,
`cvv`, `card`, `nik`, `ktp`, `npwp` or `kode verifikasi`, the recorder **does not read the field's value at all**; it only
notes that something was typed. Such a step is `type` with `sensitive: true` and `text: "{{#start.kode_verifikasi#}}"`, and
`start` gets an input of type `secret` with no default. A **login form** (any form with a visible password field) is not
recorded at all: a comment (`# login: pakai profil "..."`) marks the place, a warning tells you to log in once with `login`
and start from that profile. An ordinary typed value becomes an input of the `start` node with what you typed as its
**default**, so it can be changed per run. If you decide afterwards that a field was sensitive, pass its step number to
`record_stop` as `sensitive_steps: [3]`: its value is dropped and the input has no default. Typed values live only in the
plugin's memory until `record_stop`; `record_status` shows an ordinary value as its length and first three characters
(`10 characters: "Lap…"`) and never a sensitive one; logs hold only the length. Query strings and fragments are left out of recorded
URLs (they can hold tokens; a warning says so).

**Stable targets.** For each action the recorder collects candidate targets from the element, counts how many elements of the
page each one matches, and picks the best one that matches **exactly one**: a test id (`data-testid`, `data-test`, `data-qa`,
`data-cy`), then role and accessible name, label, placeholder or `name`, a stable id (not one that looks generated, such as
`:r1:`, `ember123`, `css-1x2y3z` or a UUID), short exact text (text with numbers or dates ranks lower), an attribute selector,
and only last a structural CSS path, marked `# rapuh: periksa manual` and in `warnings`. Inside a repeated row or card it
scopes the target with `within: { role: row, has_text: "..." }` instead of an index; row text that equals something you typed
follows that input, and row text that looks like data that changes is a warning. The chosen candidate is checked once more with
the plugin's own locators while the page is still the one you acted on. Up to two other candidates are saved as `fallbacks`.

```yaml
- { id: s2, type: browser-automation.type, session: "{{#open.data.session#}}", target: { role: searchbox, name: "Cari tugas", exact: true }, fallbacks: [ { label: "Cari tugas", exact: true } ], text: "{{#start.cari_tugas#}}", submit: true }
- { id: s3, type: browser-automation.click, session: "{{#open.data.session#}}", target: { role: button, name: "Selesai", exact: true, within: { role: row, has_text: "{{#start.cari_tugas#}}" } } }
```
The result is an ordinary workflow (`graphrt validate` accepts it): `start` with `variables`, the `browser-automation.*` nodes, a
final `close` and an `answer`. A step that fails stops the run; the recorder adds no retry (see Usage). Nothing is replayed by the
plugin itself.

**Limits of the recording window:** one window (popups are closed and noted), dialogs are dismissed, actions inside iframes are
not recorded (a warning says so), file uploads, sliders and multiple-choice lists are skipped with a warning, an emptied field is
not recorded, there is no pause. One recording exists at a time. Use it only on sites whose rules allow automation.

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
8. **The network log is a filtered summary, not traffic.** Only hosts the caller listed in `open`'s `capture_network`, only method, URL with masked query, status and
   timing, never a body, header or cookie; Google Analytics identifiers are dropped. See [Checking analytics events](#checking-analytics-events).
9. **Page text is untrusted.** `snapshot`, `extract` and `network_log` mark their results `untrusted_content: true`. Treat what a page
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

**Pause and resume.** `record_pause` stops the recording of what you do in the window until `record_resume`: nothing done in
between becomes a step, a warning or a value the plugin looks at, and the field you were typing in is taken as it stands at the
pause (and its text since then is dropped at the resume), so click away from a field before pausing if you want to type the rest
later. When you resume on a **different page** than you paused on, the workflow opens that page itself at that point and says so
in a warning; a login done during the pause is not part of the workflow (use a saved login). The 30 minute limit keeps counting.
Pausing a paused recording, or resuming one that is not paused, changes nothing.

## Prerequisites
- Node.js >= 20
- graphrt 0.18.0 or newer (the manifest declares the plugin sandbox, including `permissions.display`)
- About 150 MB of disk for Chromium
- For `login`, `record_start` and `open` with `headed`: a desktop session (a screen) on the machine the plugin runs on. On Linux
  graphrt gives a plugin process only the variables its manifest lists, so the manifest lists `DISPLAY`, `WAYLAND_DISPLAY` and `XAUTHORITY`
  (without them a window cannot find the screen); the graphrt process itself must have them, i.e. be started from the desktop session.

## Installation
**From the catalog** (graphrt Desktop or the command line): the plugin is experimental, so its version is a pre-release and the marketplace
offers it in the **beta channel** only, on purpose (`index.json` and a plain `graphrt plugin search` list stable plugins, and the plain
`graphrt plugin install browser-automation` says "has no stable version in the marketplace"). Ask for the beta channel:
```bash
graphrt plugin search --channel beta browser          # lists browser-automation (graphrt 0.16 or newer has --channel)
graphrt plugin install browser-automation --channel beta --yes
graphrt plugin install browser-automation@0.1.0-experimental.13 --yes   # an exact version also works on older graphrt, without --channel
```
(`--yes` because an experimental plugin with a ToS risk is not installed without it; run it from a folder that has no `browser-automation`
directory, or graphrt takes that directory as the source.) In Desktop, switch the beta channel on in the plugin page. The catalog entry says `needs_browser`,
so Desktop downloads Chromium for the bundled Playwright after it installs the plugin (`node node_modules/playwright/cli.js install chromium`
inside the plugin folder, into Playwright's default cache under `HOME`; about 150 MB, needs network access once). If that download fails the
first operation fails with `setup_required` and the command to run by hand. Before you use it, read the terms of every site you allowlist:
the catalog marks this plugin **ToS risk: medium** (see the warning at the top of this file and [docs/tos-audit.md](../docs/tos-audit.md)).

**From a source checkout:**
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
`example.yaml` is read-only: `open` → `snapshot` → `close` on `example.com`. To check analytics events after a click, see [`analytics-qa.yaml`](analytics-qa.yaml).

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
- **Agent tools:** every operation (`network_log` included) except `login`, `logout` and the five `record_*` operations is a tool (`browser-automation/open` and so on). Agents need
  `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1` for `click`, `type`, `press` and `select` (see [Agent policy](#credentials-scopes-pricing-and-agent-policy)).

## Configuration
| Env var | Required | Default | Description |
|---------|----------|---------|-------------|
| `BROWSER_AUTOMATION_ALLOWED_DOMAINS` | **yes** | *(empty: everything refused)* | Comma-separated exact hosts or `*.example.com` (subdomains only). `*` and `*.com` are refused |
| `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT` | no | off | `1` lets an agent call `click`, `type`, `press` and `select`; nodes are unaffected |
| `BROWSER_AUTOMATION_SESSION_KEY` | for saved logins | *(unset)* | **Secret.** 32 random bytes as base64 (`openssl rand -base64 32`); encrypts the profile files. Keep it in the secret store, not in a workflow |
| `BROWSER_AUTOMATION_RECORDINGS_DIR` | no | *(unset: a recording is only returned)* | Folder where `record_stop` also saves the workflow (created with mode 700; files 600, never overwritten) |
| `BROWSER_AUTOMATION_STATE_DIR` | no | `~/.graphrt/browser-automation/profiles` | Folder with the encrypted profile files (created with mode 700; files 600) |
| `BROWSER_AUTOMATION_TOOL_PROFILES` | no | *(none)* | Comma-separated profile names an **agent** may use (`open` with `profile`, `session_status`); nodes may use any profile |
| `BROWSER_AUTOMATION_RESPECT_ROBOTS` | no | `1` | `0` ignores robots.txt (only for sites you own) |
| `BROWSER_AUTOMATION_STRICT_SUBRESOURCES` | no | `0` | `1` limits images, scripts and XHR to the allowlist too |
| `BROWSER_AUTOMATION_MAX_ACTIONS` | no | `100` | Actions per session: open, goto, click, type, press, select, drag (1–500). Over it: `limit_reached`, session closed |
| `BROWSER_AUTOMATION_MAX_SESSION_MINUTES` | no | `10` | Total life of a session (1–30) |
| `BROWSER_AUTOMATION_SESSION_IDLE_SECONDS` | no | `120` | A session unused this long ends (5–1800) |
| `BROWSER_AUTOMATION_MAX_SESSIONS` | no | `2` | Sessions alive at once (1–4); `open` over it is `limit_reached` |
| `BROWSER_AUTOMATION_MAX_NAVIGATIONS_PER_MINUTE` | no | `20` | Navigations per host per minute (1–600), redirects included. Over it: `limit_reached` |
| `BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS` | no | `500` | Fixed minimum gap between write actions of one session (100–5000). A politeness limit, never randomised |
| `BROWSER_AUTOMATION_MAX_DOWNLOAD_MB` | no | `30` | Bytes one session may receive in total (1–200) |
| `BROWSER_AUTOMATION_SCREENSHOT_DIR` | no | `~/.graphrt/browser-automation/screenshots` | Where `screenshot` writes PNGs (folder mode 700, files 600, generated names, deleted after 24 hours) |
| `BROWSER_AUTOMATION_AUDIT_FILE` | no | *(off)* | Also write the action log lines to this JSONL file (mode 600, rotated at 5 MB) |
| `GRAPHRT_LIVE_VIEW_DIR` | no | *(unset)* | Set by a host that shows pages live (the graphrt desktop app); frames stay on the machine |

Several workers at once (for example web, Android and iOS as the items of a parallel `iteration`): `BROWSER_AUTOMATION_MAX_SESSIONS`
(default 2) is the number of browser sessions alive at once and a saved login profile serves one session at a time. How to size and
limit the fan-out is in [docs/parallel-workers.md](../docs/parallel-workers.md) ([Indonesian](../docs/parallel-workers.id.md)).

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
| `login`, `logout`, `record_start`, `record_status`, `record_pause`, `record_resume`, `record_stop`; `open` with `headed` or `highlight` | free | **node only**: never offered to an agent (an agent cannot open a window on your screen or watch what you do in it) |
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
| `not_found` | The target (and its fallbacks) matched no element within `timeout_seconds`, the host does not resolve, the profile does not exist yet, or the recording is unknown or was already collected |
| `ambiguous_target` | The target matched several elements and no `nth` was given |
| `stale_ref` | The element behind a `ref` is gone or changed (nothing was done) |
| `session_lost` | The session is unknown or ended (closed, idle, time limit, limit, 429); start again from `open` |
| `limit_reached` | Too many actions, sessions or navigations, or a login window or recording is already open; the message names the setting |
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
  A "sign in with ..." popup is closed, so the sign-in page must be on an allowlisted host. The recorder window needs a screen too.
- **`network_log` sees what the browser sends, not what the site stores.** It parses Google Analytics 4 (`/g/collect`) only; Universal Analytics, Measurement Protocol
  and other vendors are listed as plain requests. Events a tag sends after `network_idle` (a timer, a scroll) need another read with the `cursor`.
- **Popups are closed.** A link that opens a new window (`target="_blank"`) does not work; the action reports
  `permission_denied` and the session keeps its one window.
- **Shadow DOM:** `role`, `text` and `label` targets reach open shadow roots, but `css` targets and `snapshot` refs do not
  go through them.
- **No `frame` for refs, no hover and no coordinates.** `drag` works on an element (onto another one or by an offset from its centre), never on a raw point of the page; `scroll` takes an element or a direction.
- **The recorder** is a first version: iframes, uploads, sliders, multiple-choice lists and clearing a field are not recorded; a
  login form is left out on purpose; selector stability is only proven on a local fixture site, not on live sites; ids are not
  compared across two page loads; a **two-step login** (user name on one screen, password on the next) is not recognised on the first screen,
  so the user name there is recorded as an ordinary input (check `inputs` and use `sensitive_steps`, or log in with `login` first
  and start the recording from the page after it); there is no live "mark as sensitive" button (use `sensitive_steps` on
  `record_stop`); the graphrt Desktop screens for it (live step panel, review and edit) are not part of this plugin.
- **Needs graphrt 0.18.0.** The manifest declares what the plugin needs for graphrt's plugin sandbox, including `permissions.display` (a
  window on the screen graphrt runs in) and a `exec` pattern for Chromium, which only graphrt 0.18.0 knows; an older graphrt refuses it.
  On a kernel with Landlock older than 9, `--plugin-sandbox enforce` also needs `--plugin-sandbox-level guard` (graphrt says so). See
  [Running under graphrt's plugin sandbox](#running-under-graphrts-plugin-sandbox).
- **Linux only for the sandbox.** Under it the plugin gets `DISPLAY` only when graphrt itself runs with one (a session, or `xvfb-run`; see Prerequisites).
- Dialogs (`alert`, `confirm`, `prompt`) are dismissed and `beforeunload` is accepted.
- `extract` and `snapshot` read the main frame (`extract` can take `frame`); content of cross-origin iframes is not part
  of a snapshot.
- The manifest asks for `secrets` and nodes accept an `access_token`, because of how the shared runner builds manifests for
  plugins that need network access. Neither is used.
- Experimental: only a local fixture site and a real Chromium were run. No live site has been tested.

## Running under graphrt's plugin sandbox
graphrt 0.18.0 and newer confine a process plugin (Landlock and seccomp, Linux): `--plugin-sandbox enforce` runs only plugins that declare what they
use, and this one does. The manifest declares, and nothing more:
- `network`: open. A manifest can only name hosts it knows in advance (`domains`), and the allowlist is yours, set in an environment variable, so it cannot be declared. **This is a known gap**: the allowlist, the public-address rules and the egress proxy are checks inside the plugin process, they are not a kernel boundary. A Chromium renderer that was exploited by an allowlisted page could reach any host, including `127.0.0.1`, the local network and cloud metadata addresses. Run it on a machine or network where that is acceptable.
- `display`: `true`, so login windows, recordings and `headed` sessions can open a window on the screen graphrt runs in. **A manifest cannot ask for it per operation**, so it is on for headless sessions as well; headless Chromium does not connect to the screen (the test runs headless sessions with a `DISPLAY` that leads nowhere), but the permission is there. X11 has no isolation between its clients: with the `DISPLAY` of your real desktop, a plugin that was taken over could read every window and send keys to them. **Run the sandboxed plugin on a dedicated screen** (`xvfb-run -a graphrt run ...`, or Xephyr), and on a machine without bubblewrap graphrt also leaves the abstract Unix sockets of the host (such as D-Bus) reachable while `display` and `network` are both on (`graphrt plugin list` says so);
- `exec`: `${GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR}/chromium*-*`, the Chromium and headless-shell folders of a Playwright install, and no other program;
- `fs.read`: the browsers folder, and `/sys/devices` and `/sys/bus` (Chromium's GPU process reads the hardware tree there and does not start without it; measured, `/sys/class`, `/sys/kernel` and `/sys/fs` are not needed). **They are still readable hardware information**: `/sys/devices` holds, among other things, network card MAC addresses, disk model and serial numbers, DMI data (`/sys/devices/virtual/dmi/id`: board and product names, serials, BIOS, sometimes the machine's UUID), PCI devices and the CPU topology, which a taken-over plugin or Chromium could use to fingerprint the machine. A manifest cannot name smaller parts of it, because which ones the GPU process needs depends on the machine; **Not `/proc`**: graphrt gives the plugin a `/proc` of its own (or only its own processes), and an explicit grant would undo that and expose the environment of every other process of your user;
- `fs.write`: the three folders below.

To run it confined:
1. Install Chromium the usual way (`npx playwright install chromium`) and grant its folder with
   `GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR` (on Linux Playwright keeps it in `~/.cache/ms-playwright`). The plugin points Playwright at it
   (unless `PLAYWRIGHT_BROWSERS_PATH` is set). A plugin whose browsers folder is not granted cannot start Chromium.
   **Keep that folder apart from every folder the plugin writes**: graphrt lets the plugin start whatever is in `chromium*-*` there, so a browsers
   folder that is, holds or sits inside the state, screenshot or recordings folder would let it write a program and run it. The plugin refuses to
   start (`invalid_input`) when they overlap, or when the folder is, or holds, your home folder.
2. Name the three folders you allow it to write by setting `GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR`, `..__SCREENSHOT_DIR` and
   `..__RECORDINGS_DIR` in graphrt's environment (the plugin reads them when its own `BROWSER_AUTOMATION_*_DIR` variable is not set;
   a folder you do not set cannot be written, and the error says which variable grants it).
3. For a window (`headed`, `login`, `record_start`) start graphrt where it has a screen. Prefer a dedicated one (`xvfb-run -a graphrt run ...`) to your desktop session: see `display` above.
   graphrt passes `DISPLAY`, `WAYLAND_DISPLAY` and `XAUTHORITY` to the plugin; without one the window fails with `browser_error`.
4. Run `graphrt run ... --plugin-sandbox enforce`. A kernel with Landlock older than 9 cannot say which Unix sockets a plugin with `display` may
   use, so graphrt refuses `enforce` there unless you add `--plugin-sandbox-level guard` (check `cat /sys/kernel/security/lsm` and `graphrt plugin list`).

Chromium itself runs with the plugin's environment minus `BROWSER_AUTOMATION_SESSION_KEY` (the key of the saved logins), and the plugin removes that
variable from its own process environment once it has read it, so no program it starts inherits it. **That does not hide the key from a
compromised Chromium**: the kernel keeps the environment a process was started with, and `/proc/<pid of the plugin's node process>/environ` still shows it
(a process cannot change that block), the plugin's node process holds it in memory, and Chromium runs as the same user inside the same sandbox. Treat the
key as readable by anything that takes over a browser page. What limits the damage: it only decrypts the profile files in the state folder
(a stolen file alone is useless without it), you can use a key made for this plugin only, and a dedicated state folder holds only the logins you saved.
If that is not acceptable, do not save logins (a session without `profile` needs no key).

A visible Chromium also writes settings and caches under its home folder, which the sandbox does not allow. The plugin therefore gives each window
a home of its own, `chromium-home` inside the state folder (`HOME` and the `XDG_*` folders of that browser process only), so nothing is written to your real home and
no folder beyond the three above is asked for. Headless sessions need none of it.

`test/sandbox.test.mjs` runs real workflows through a real graphrt with exactly the shipped manifest, headless and (under `xvfb-run -a`) with a visible window.
Measured with graphrt 0.18.0, Linux kernel with Landlock 6 (`--plugin-sandbox-level guard`), real Chromium, under Xvfb: `open`, `wait_for` with
`request: {event_name: page_view}`, `network_log`, a click and a `screenshot` all ran confined, headless and headed.

## Development
```bash
npm test                                            # unit tests and fakes: no browser starts
npm run test:e2e                                    # real Chromium against local fixture sites (needs `npx playwright install chromium`)
xvfb-run -a npm run test:e2e                        # also the tests that open a REAL visible window (they skip without a display)
BROWSER_AUTOMATION_E2E=1 BROWSER_AUTOMATION_SANDBOX_GRAPHRT=/path/to/graphrt xvfb-run -a node --test test/sandbox.test.mjs   # graphrt 0.18.0 or newer, under --plugin-sandbox enforce
```
A CI job that runs all of this under Xvfb, with Chromium installed inside the plugin folder, is proposed in a separate pull request (it changes `.github/workflows/ci.yml`, which needs a code owner); until it is merged these suites run only locally.
The end-to-end tests serve a fake task dashboard from `test/fixtures/site.mjs` on 127.0.0.1 (the allowlisted origin), a
second origin on 127.0.0.2 (public but **not** allowlisted) and an `::1` server that stands for an internal target; they
make 127.0.0.x "public" through the `allowedTestHosts` dependency, which exists only for tests and is never read from the
environment. The saved-login tests (`test/e2e-profiles.test.mjs`) use a fake login page on that site; a script plays the
person in the login window (headless Chromium stands in for the visible one) and then every output is searched for the fake
password, cookie and localStorage values. The recorder tests (`test/e2e-recorder.test.mjs`) do the same with real mouse and
keyboard input in the recording window: they compare the recorded workflow with a golden file (`UPDATE_GOLDEN=1` rewrites it),
replay it on two variants of the page (ids, classes and row order change, labels do not) and on a renamed button (the replay must
fail with `not_found`), let a hostile page forge events, and search every output for typed code, card and password sentinels.
`test/recorder-*.test.mjs` test the selector ranking, the step engine and the YAML writer without a browser; the YAML tests run
`graphrt validate` when the CLI is installed. `test/e2e-hostile.test.mjs` is the hostile-page suite (a window-opening loop, a meta refresh and a form
that point at another site, `data:`/`file:` links, a page with thousands of elements, a closed shadow root, a page that never finishes loading,
a redirect loop) and the `headed`/`highlight` tests; `test/e2e-headed.test.mjs` repeats the window tests in a really visible window;
`test/sandbox.test.mjs` runs a workflow under `--plugin-sandbox enforce`. They run no paid calls and touch no real site.
- `lib/allowlist.mjs`, `lib/target.mjs` and `lib/navigation-policy.mjs` hold the pure rules.
- `lib/profile-crypto.mjs`, `lib/profile-store.mjs` and `lib/profile-lock.mjs` are the encrypted profile files and their
  locks; `lib/login-manager.mjs` is the login window.
- `lib/recorder.mjs` is the recording window and its events; `lib/recorder-page-script.mjs` is the in-page script,
  `lib/recorder-selectors.mjs` ranks targets, `lib/recorder-steps.mjs` turns events into steps and `lib/recorder-yaml.mjs` writes the workflow.
- `lib/session-manager.mjs` owns sessions, limits and the network layers; `lib/page-scripts.mjs` holds the fixed in-page
  functions (run in an isolated world by `lib/page-reader.mjs`).
- `lib/address-policy.mjs`, `lib/egress-proxy.mjs`, `lib/request-guard.mjs`, `lib/url-policy.mjs`, `lib/page-hardening.mjs`,
  `lib/live-view.mjs`, `lib/slot-limiter.mjs`, `lib/robots-checker.mjs`, `lib/robots.mjs` and `lib/wildcard.mjs` are copies
  of `shared/optional/lib/`, shared with `web-browser`; edit them there.

## Changelog
All notable changes to this plugin. Versions match the `browser-automation-v<version>` tags and GitHub Releases.

### [Unreleased]
Manifest version 0.1.0-experimental.13, not released yet.

#### Changed
- The manifest now declares the plugin sandbox (`permissions.display`, `exec`, `fs`: no `/proc`, only `/sys/devices` and `/sys/bus`) and needs graphrt 0.18.0 (`min_graphrt_version`), so `--plugin-sandbox enforce` runs the plugin, headless and with a window. It replaces `sandbox-profile.json` (removed) and its hand-edited copy of the manifest. Chromium is found through the new `GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR` grant (or `PLAYWRIGHT_BROWSERS_PATH`); a Chromium inside the plugin folder is still used when nothing else is set. See [Running under graphrt's plugin sandbox](#running-under-graphrts-plugin-sandbox).
- The plugin removes `BROWSER_AUTOMATION_SESSION_KEY` from its own process environment after reading it (the README says plainly that `/proc/<pid>/environ` still shows it), compares the browsers folder with the writable folders after resolving symbolic links, and also against the `GRAPHRT_PLUGIN_BROWSER_AUTOMATION__*_DIR` grants, and the sandbox tests prove that no other process's environment is readable (with and without bubblewrap) instead of accepting `ENOENT`.
- The plugin refuses a `GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR` that overlaps the state, screenshot or recordings folder, or that is or holds the home folder (`invalid_input`), and Chromium no longer inherits `BROWSER_AUTOMATION_SESSION_KEY`.
- A visible Chromium (`login`, the recorder, `headed`) now runs with its own home folder, `chromium-home` inside the state folder, instead of the user's home; a sandboxed window could not start without it.

#### Fixed
- Under the plugin sandbox a window failed with `browser_error` (the sandbox blocked the screen, and Chromium's writes to the user's home).
- The `wait_for` documentation gave the URL glob `*/dashboard*`, which never matches a full URL: in a URL glob `*` stops at `/`. The example is now `**/dashboard*`, and the README says how the URL glob differs from the `path` glob of `network_log`.
- `record.yaml` failed under `graphrt run`: its `human-input` step stopped the run and killed the plugin and the recording window. `record_stop` and `record_status` now take `wait_seconds` (0 to 85) and wait for the person to close the window; `record.yaml` has no `human-input` step any more.

#### Added
- `goto` (another page of the same session, same gates as `open`), `scroll` (an element into view, or the page by direction) and `drag` (onto an element or by an offset; needs the input opt-in as an agent tool). They exist for the [qa-tracking workflow](../qa-tracking/README.md), whose triggers are a page load, a click, an element becoming visible and a swipe.
- `wait_for` with `request: {host, path, event_name, count, cursor, outcome}`: waits until the requests the session recorded (`capture_network`) match, or until `count` Google Analytics 4 events called `event_name` were sent, counted from a `cursor`. It works after a client-side route change, where `network_idle` returns at once. Returns `request_matches` and a new `cursor`.
- `network_log` returns `event_counts` (`{"page_view": 2}`) next to `event_names`, so a doubled event is visible; `event_names` is unchanged.
- `network_log` (read only; a workflow node and an agent tool, no `BROWSER_AUTOMATION_TOOL_ALLOW_INPUT`) and `open` with `capture_network`: a bounded (500) per-session summary of the requests to hosts the caller lists, with Google Analytics 4 `/g/collect` calls (GET and POST batches) parsed into events, secrets masked, identifiers dropped, blocked requests listed with their reason, and `analytics-qa.yaml`. Recording is off unless `open` asks; no `evaluate`, no bodies, headers or cookies.
- Phase P5: `record_pause` and `record_resume` (node only; a real pause, `record_status` shows `paused`), `open` with `headed` and `highlight` (node only; a visible, framed test run, logged as `headed`/`highlight`), the sandbox profile (`sandbox-profile.json`, `GRAPHRT_PLUGIN_BROWSER_AUTOMATION__*_DIR` grants, Chromium found inside the plugin folder), hostile-page and real-window tests (run locally; their CI job is a separate pull request).
- Phase P3, the click recorder: `record_start`, `record_status` and `record_stop` (node only), `record.yaml`, and `BROWSER_AUTOMATION_RECORDINGS_DIR`. Targets take `has_text` (with `role` or `css`) and `fallbacks` (at most two, used only when the main target matches nothing, reported as `used_fallback`) on `click`, `type`, `press`, `select` and `wait_for`.
- Phase P2, saved logins: `login` and `logout` (node only) and `session_status`; `open` takes `profile`, `close` takes `save_profile`. Profiles are Playwright `storageState` encrypted with AES-256-GCM under `BROWSER_AUTOMATION_SESSION_KEY`, bound to the domains allowlisted at login, locked per profile, and written atomically. New settings `BROWSER_AUTOMATION_SESSION_KEY`, `BROWSER_AUTOMATION_STATE_DIR` and `BROWSER_AUTOMATION_TOOL_PROFILES`; new error kind `session_expired`; `graphrt-settings.json`.
- First version (phase P1): `open`, `snapshot`, `click`, `type`, `press`, `select`, `wait_for`, `extract`, `screenshot` and `close`, with the domain allowlist, sessions and limits, element targets and refs, the action log and the agent policy.

#### Fixed
- The recorder no longer loses the `wait_for` after a click when the browser reports the page change before the page reports the click (they travel separately; seen once on a slow CI machine), and a page change whose history cannot be read is retried once and otherwise warned about instead of dropped without a trace.
- A folder the plugin cannot write (screenshots, saved logins, recordings) is now a clear `browser_error` that names the folder and what to check, instead of a raw `plugin_exception`; a recording that cannot be saved to `BROWSER_AUTOMATION_RECORDINGS_DIR` is still returned with a warning.
- A templated value inside a nested object (`target: { name: "{{#start.x#}}" }`) arrives from graphrt with a `<key>_raw` sibling; those are now ignored instead of refused as unknown keys.

## License
Apache-2.0
