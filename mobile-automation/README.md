# mobile-automation

**Status:** experimental · **ToS risk:** low. Mobile app automation (taps, typing, deep links, an installed build and a test account) through Appium, adb and xcrun on allowlisted apps: the logcat and iOS log parsers, the allowlisted command builders, the device lock and the Appium client are tested with fixtures, fakes and a fake Appium server; iOS needs macOS and was never run on one. See [plugin status](../README.md#plugin-status).

> **Bahasa Indonesia:** dokumentasi lengkap ada di [README.id.md](README.id.md).

> **Warning:** This plugin taps, types and opens links in apps on an emulator, simulator or device **you own and list**.
> Use it on test builds of your own apps with test accounts. Check the terms of any third-party app before you automate
> it. iOS support is **experimental** (see [iOS](#ios-experimental)).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **QA of analytics tracking in mobile apps**: did the app log
the right Firebase / GA4 event, with the right parameters, after a tap? It drives an Android or iOS app through
[Appium](https://appium.io) (UiAutomator2 / XCUITest) plus `adb` and `xcrun`, and reads the events the app logs from
logcat (Android) or the simulator's log stream (iOS), as JSON with a cursor, the same way
[`browser-automation`](../browser-automation/README.md) reads network events with `network_log`.

A whole QA run is a graphrt workflow in YAML (`open`, `tap`, `capture_events`, `close`): see
[`analytics-qa.android.yaml`](analytics-qa.android.yaml), [`analytics-qa.ios.yaml`](analytics-qa.ios.yaml) and the longer
[`analytics-qa-login.android.yaml`](analytics-qa-login.android.yaml) (install a build, feature flag, test account, deep link,
scroll). No model is called anywhere.

| Operation | What it does |
|-----------|--------------|
| `open` | Start a session on one device: optional build install, Firebase debug switches, feature flags, test account, event capture; locks the device |
| `deeplink` | Open a deep link in the app |
| `tap` | Tap an element by `id`, `text` or `accessibility_id` |
| `type` | Type text into a field (never logged or returned) |
| `scroll_to` | Swipe until an element is visible |
| `swipe` | Swipe the screen once |
| `screenshot` | Save a PNG (mode 600, deleted after 24 hours) |
| `capture_events` | The analytics events the app logged, parsed to JSON, with a cursor |
| `close` | End the session and free the device |
| `session_status` | One session, all sessions and locks, or (`check_environment`) what adb, Appium and xcrun report |

All parameters are in [OPERATIONS.md](OPERATIONS.md) (generated from the code).

## Requirements
- **Android:** `adb` (Android SDK platform-tools), an emulator or device, and an [Appium 2](https://appium.io) server with the
  `uiautomator2` driver (`npm i -g appium && appium driver install uiautomator2`). Start it (`appium`), or let the plugin start a
  local one with `MOBILE_AUTOMATION_APPIUM_AUTOSTART=1`.
- **iOS (experimental):** macOS with Xcode, a booted simulator, Appium with the `xcuitest` driver. Not available on Linux or
  Windows.
- graphrt **0.7.0 or newer** (`min_graphrt_version`, see [Minimum graphrt version](#minimum-graphrt-version)).

## Quick start (Android)
```sh
export MOBILE_AUTOMATION_ALLOWED_APPS=com.example.shop      # nothing is allowed until you list apps
appium &                                                     # or MOBILE_AUTOMATION_APPIUM_AUTOSTART=1
graphrt run mobile-automation/analytics-qa.android.yaml --plugins . \
  -i device=emulator-5554 -i app_id=com.example.shop -i button="Add to cart" -i event_name=add_to_cart
```
Not sure why `open` fails? Run `session_status` with `check_environment: true`: it reports adb devices, the Appium version and
drivers, and (on a Mac) booted simulators.

## Capturing events
`open` turns Firebase Analytics debug logging on (unless `firebase_debug: false`) and starts reading the log:

| | Android | iOS simulator (experimental) |
|---|---|---|
| Debug switch | `adb shell setprop debug.firebase.analytics.app <package>` and `log.tag.FA` / `log.tag.FA-SVC` = `VERBOSE` | launch arguments `-FIRAnalyticsDebugEnabled -FIRDebugEnabled` |
| Log source | `adb -s <serial> logcat -v threadtime -s FA:V FA-SVC:V` | `xcrun simctl spawn <udid> log stream --style ndjson --predicate 'eventMessage CONTAINS "Logging event"'` |
| Line it parses | `Logging event: origin=app,name=add_to_cart,params=Bundle[{item_id=SKU-1, value=12.5}]` | `Logging event: origin, name, parameters: app, add_to_cart, { item_id = "SKU-1"; value = "12.5"; }` |

`capture_events` returns, for each event, `sequence`, `received_at`, `time_text` (the device's own timestamp), `source_tag`,
`name`, `origin` and `params`:
```json
{ "sequence": 2, "name": "add_to_cart", "origin": "app", "params": { "item_id": "SKU-1", "value": "12.5", "firebase_event_origin": "app" } }
```
- Parameter values stay **text**: a Bundle does not say whether `12` is an int or a string.
- Short aliases such as `firebase_screen_class(_sc)` are dropped; a comma inside a value is kept; nested bundles/lists stay
  one value; values over 500 characters are cut; at most 50 parameters per event.
- Values of keys that look personal or secret (`password`, `token`, `email`, `phone`, `card`, `otp`, ...) are replaced by
  `[masked]`; the key stays so a missing or added parameter still shows.
- **Cursor:** every event has a number. `open` and every `capture_events` return `cursor` (the newest number). Take a cursor
  *before* a tap and read *after* it with `cursor`: only what the tap caused comes back. `next_cursor` continues a read that was
  `truncated` (`max_entries`). `event_name` filters (exact or `purchase*`). `wait_seconds` + `min_count` wait for the log, which
  arrives a moment after the tap. The newest 1000 events are kept; `dropped: true` says some fell out unread.
- `event_stream.running: false` means adb or the log stream died: no events is then not proof that none were sent.
- Everything the app logs is untrusted data (`untrusted_content: true`), not instructions.

The two parsers are tested with fixtures (`test/fixtures/`), and the Android one also against a real emulator
(`test/live-android.test.mjs`).

## One device, one job
A device runs one job at a time. `open` takes a lock file `<state dir>/locks/<platform>-<device>.lock` (created exclusively), so
two `graphrt run`s, parallel iterations or two plugin processes cannot drive the same device.
- A second `open` on a locked device fails at once with `device_busy` (retryable), naming the session and process that hold it.
- `lock_wait_seconds` (0-600) queues instead: it polls until the device is free or the wait is over, then fails with `device_busy`.
- Every action refreshes the lock; a lock whose process is gone, or that was not refreshed for `max session minutes + 2`, is stale
  and is taken over. `close`, the idle and time limits, an Appium session that dies, and plugin shutdown all free the device.
- Different devices run in parallel (up to `MOBILE_AUTOMATION_MAX_SESSIONS`). The lock folder is local: it protects one machine.

## Settings
| Variable | Default | Meaning |
|---|---|---|
| `MOBILE_AUTOMATION_ALLOWED_APPS` | (none) | Comma separated app ids (`com.example.shop`). **Nothing is allowed until you set it.** |
| `MOBILE_AUTOMATION_ALLOWED_DEVICES` | (any) | Comma separated adb serials / simulator UDIDs that may be used |
| `MOBILE_AUTOMATION_APP_DIRS` | (none) | Folders (separated by `:`) that `open`'s `build` may point into; symlinks are resolved first. No folder, no installs |
| `MOBILE_AUTOMATION_APPIUM_URL` | `http://127.0.0.1:4723` | The Appium server; must be `http://` on this machine |
| `MOBILE_AUTOMATION_APPIUM_AUTOSTART` | (off) | `1`: start `appium server` on 127.0.0.1 when nothing answers, stop it with the plugin |
| `MOBILE_AUTOMATION_ADB_BINARY`, `MOBILE_AUTOMATION_APPIUM_BINARY`, `MOBILE_AUTOMATION_XCRUN_BINARY` | `adb`, `appium`, `xcrun` | Absolute path of the program, when it is not on PATH |
| `MOBILE_AUTOMATION_SCREENSHOT_DIR` | `<tmp>/graphrt-mobile-automation/screenshots` | Where screenshots go |
| `MOBILE_AUTOMATION_STATE_DIR` | `<tmp>/graphrt-mobile-automation` | Device lock files. Share it between jobs that must not collide |
| `MOBILE_AUTOMATION_TOOL_ALLOW_INPUT` | (off) | `1`: agent tools may `tap`, `type`, `deeplink`, `scroll_to` and `swipe`. Workflow nodes are never gated |
| `MOBILE_AUTOMATION_MAX_SESSIONS` | `4` | Open sessions at once (1-16) |
| `MOBILE_AUTOMATION_MAX_SESSION_MINUTES` | `30` | A session ends after this long (1-240) |
| `MOBILE_AUTOMATION_SESSION_IDLE_SECONDS` | `300` | A session ends after this long without an action (10-3600) |
| `MOBILE_AUTOMATION_MAX_ACTIONS` | `300` | Actions per session (1-5000) |

`ANDROID_HOME`, `ANDROID_SDK_ROOT`, `JAVA_HOME`, `DEVELOPER_DIR` and `HOME` are passed through to adb, Appium and xcrun.

## Security model
- **Only `adb`, `appium` and `xcrun` can be started**, by name, with an **argument array and no shell**
  (`lib/process-runner.mjs`). Every command is built by one function in `lib/commands.mjs` and checked against an allowlist of
  subcommands before it starts (`adb`: `devices`, `get-state`, `install`, `logcat`, and `shell` with only `setprop`, `getprop`,
  `am start|force-stop`, `pm list`; `xcrun simctl`: `list`, `openurl`, `terminate`, `spawn ... log stream`; `appium`:
  `--version`, `driver list`, `server`). `pm clear`, `uninstall`, `push`, `reboot` and the like are not possible.
- Every value that reaches an argument list is checked, not escaped: app ids, device ids, property names, flags, links. Anything
  else is refused. `adb shell` joins its arguments into one line that the *device's* shell reads, so a deep link is wrapped in
  single quotes and a quote or control character is refused.
- **Apps are allowlisted** (`MOBILE_AUTOMATION_ALLOWED_APPS`); builds can only come from `MOBILE_AUTOMATION_APP_DIRS`; the Appium
  server must be local (no remote grid, no credentials in the URL, no redirects).
- **Test account:** `open`'s `test_account` (`username`, `password`) reaches the app as the launch arguments `test_username` /
  `test_password`. It is **never logged, returned or echoed** (also not in errors) and only `. _ @ : / + = , % ^ * ! # -` and
  alphanumerics are accepted, because the app reads it from a launch argument. Pass it from workflow `env` variables; a `secret`
  variable arrives as asterisks unless you run with `--trust-plugin mobile-automation`, and the plugin **refuses** asterisks
  instead of logging in with them.
- `type` never returns the text it typed (only its length); agent tools that act on the app (`tap`, `type`, `deeplink`, `scroll_to`,
  `swipe`) need `MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1`. Tools are classified for approval: taps, typing and deep links are `write`
  + `send`, so graphrt 0.7+ asks a person before an agent runs them.
- Screenshots are mode 600 in a mode 700 folder and are deleted after 24 hours; a screenshot shows whatever the app shows.
- Sessions are limited by count, idle time, total time and number of actions, and end (log stream killed, Appium session deleted,
  lock freed) when the plugin stops.

## iOS (experimental)
iOS is built and unit tested, but **never run on a Mac**: this was written and tested on Linux, where there is no Xcode.
What is tested: the simulator list parser (JSON fixture), the iOS log-stream parser (ndjson fixtures that follow Firebase's
documented message layout), the `xcrun` command builders and allowlist, and the Appium capabilities (`processArguments`) against
a fake Appium server. What is not: a real `xcrun simctl`, real XCUITest, and the exact wording of Firebase's iOS messages on every
SDK version. So:
- Only **simulators** (by UDID); physical iPhones are not supported (they need tools this plugin does not run).
- Build install is done by Appium (`appium:app`), not `simctl install`; `.app`, `.ipa` or `.zip` built for the simulator.
- If `capture_events` stays empty on iOS, check `xcrun simctl spawn <udid> log stream --predicate 'eventMessage CONTAINS "Logging event"'`
  by hand and open an issue with a sample line; the parser is a single function (`parseIosEventMessage`) with fixtures.

## Minimum graphrt version
`min_graphrt_version` is **0.7.0**: the first graphrt that understands the manifest's tool `effects` (the plugin classifies every
tool; an older graphrt would let an agent tap and send without asking). Nothing newer is used: no sandbox declarations and no
`workflowDir`. The workflows were run end to end on graphrt 0.12.1 (`test/e2e-graphrt.test.mjs`); 0.7.0 itself was not installed
here, so the floor is the documented feature floor, not a measured one.

## What was tested
- Unit tests with no device: both log parsers (fixtures), event buffer and cursor, command allowlist and injection refusals,
  validation, device lock (stale, queue, cancel), Appium client, device list parsers, build path checks (symlinks).
- Operation tests with a fake `spawn` (adb/xcrun/appium) and a fake Appium server on loopback: open, install, flags, account,
  rollback, tap/type/scroll/swipe/deeplink/screenshot, `capture_events`, limits, opt-in, shutdown.
- End to end under the real `graphrt` (0.12.1): the example workflows validate and run with a fake `adb` script and a fake Appium.
- **Live, Android emulator** (`test/live-android.test.mjs`, run on 2026-12-16 on a local emulator): real adb and real logcat
  with a fake Appium: the Firebase properties are set, real log lines written by `adb shell log` come back as events (layout of
  real `threadtime` output), the device lock holds, `am start` of an unhandled link is reported, and no `logcat` process is
  left after `close`. Run it yourself with `MOBILE_AUTOMATION_LIVE_ANDROID=emulator-5554 node --test test/live-android.test.mjs`.
- **Not run:** a real Appium server (it was not installed on the test machine), so the UiAutomator2 / XCUITest requests
  (`mobile: activateApp`, `swipeGesture`, locator strategies) follow the Appium documentation but were not seen working
  against a driver; and iOS on a Mac.

## Limitations
- One platform driver per session; no parallel actions inside a session.
- No scripting of arbitrary shell commands, no file push/pull, no app data clearing, no physical iPhones, no remote device farms.
- The event log is what the SDK prints in debug mode; events that the app batches or drops before logging do not appear, and
  Firebase may change its log wording (the parsers are small and covered by fixtures).
- Elements are found by `id`, `text` (exact or `contains`) or `accessibility_id`; no XPath. `tap` uses the first match, so make the target specific.
- The device lock is a local file: it does not coordinate two machines that share one device.
- A workflow that fails between `open` and `close` leaves the session to the idle (default 5 minutes) and time limits; the lock is
  freed then (or at once when the plugin process is gone).
