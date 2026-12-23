import assert from "node:assert/strict";
import { mkdir, readFile, realpath, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { androidResponder, createHarness, eventually, rejection, SIMULATORS } from "./helpers.mjs";

const OPEN = { platform: "android", app_id: "com.example.shop", device: "emulator-5554" };
const EVENT_LINE = "12-16 10:00:02.456  4242  4301 V FA-SVC : Logging event: origin=app,name=add_to_cart,params=Bundle[{item_id=SKU-1, value=12.5}]";
const PURCHASE_LINE = "12-16 10:00:03.000  4242  4301 V FA-SVC : Logging event: origin=app,name=purchase,params=Bundle[{transaction_id=T1, value=12.5}]";
let harness;
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

async function opened(args = OPEN, options) {
  harness = await createHarness(options);
  const { data } = await harness.runNode("open", args);
  return data;
}

describe("open", () => {
  test("starts a session: lists the device, sets the Firebase debug properties, clears the log, streams logcat, creates the Appium session", async () => {
    const data = await opened();
    assert.match(data.session, /^ma_[0-9a-f]{16}$/);
    assert.equal(data.device, "emulator-5554");
    assert.equal(data.cursor, "0");
    const commands = harness.spawnCalls.map((call) => `${call.command} ${call.args.join(" ")}`);
    assert.ok(commands.includes("adb -s emulator-5554 shell setprop debug.firebase.analytics.app com.example.shop"));
    assert.ok(commands.includes("adb -s emulator-5554 shell setprop log.tag.FA VERBOSE"));
    assert.ok(commands.includes("adb -s emulator-5554 logcat -c"));
    assert.ok(commands.includes("adb -s emulator-5554 logcat -v threadtime -s FA:V FA-SVC:V"));
    const create = harness.appium.requests.find((request) => request.path === "/session");
    assert.equal(create.body.capabilities.alwaysMatch["appium:appPackage"], "com.example.shop");
    assert.equal(create.body.capabilities.alwaysMatch["appium:udid"], "emulator-5554");
    assert.ok(harness.appium.requests.some((request) => request.path.endsWith("/execute/sync") && request.body.script === "mobile: activateApp"));
    for (const call of harness.spawnCalls) assert.equal(call.options.shell, false);
  });

  test("picks the only attached device when `device` is left out, and asks for it when several are attached", async () => {
    harness = await createHarness({ responder: androidResponder({ "devices -l": { stdout: "List of devices attached\nemulator-5554\tdevice model:Pixel_6\n" } }) });
    const { data } = await harness.runNode("open", { platform: "android", app_id: "com.example.shop" });
    assert.equal(data.device, "emulator-5554");
    await harness.cleanup();
    harness = await createHarness();
    const error = await rejection(harness.runNode("open", { platform: "android", app_id: "com.example.shop" }));
    assert.equal(error.kind, "invalid_input");
    assert.match(error.message, /emulator-5554, emulator-5556/);
  });

  test("an app the owner did not list is refused before anything starts", async () => {
    harness = await createHarness();
    const error = await rejection(harness.runNode("open", { ...OPEN, app_id: "com.other.app" }));
    assert.equal(error.kind, "permission_denied");
    assert.equal(harness.spawnCalls.length, 0);
  });

  test("with no app list nothing is allowed", async () => {
    harness = await createHarness({ environment: { MOBILE_AUTOMATION_ALLOWED_APPS: "" } });
    assert.equal((await rejection(harness.runNode("open", OPEN))).kind, "permission_denied");
  });

  test("a device outside MOBILE_AUTOMATION_ALLOWED_DEVICES is refused", async () => {
    harness = await createHarness({ environment: { MOBILE_AUTOMATION_ALLOWED_DEVICES: "emulator-5556" } });
    assert.equal((await rejection(harness.runNode("open", OPEN))).kind, "permission_denied");
    assert.equal(harness.spawnCalls.some((call) => call.args.includes("setprop")), false, "the device is not touched");
  });

  test("feature flags and a test account need `activity` on Android, and the account never shows in any result or error", async () => {
    harness = await createHarness();
    const account = { username: "qa.user@example.com", password: "S3cret!pass" };
    const error = await rejection(harness.runNode("open", { ...OPEN, test_account: account }));
    assert.equal(error.kind, "invalid_input");
    assert.equal(error.message.includes(account.password), false);
    const { data } = await harness.runNode("open", { ...OPEN, device: "emulator-5556", activity: ".MainActivity", feature_flags: { new_checkout: true, variant: "b" }, test_account: account });
    assert.equal(JSON.stringify(data).includes(account.password), false);
    const create = harness.appium.requests.filter((request) => request.path === "/session").at(-1);
    assert.equal(create.body.capabilities.alwaysMatch["appium:optionalIntentArguments"], "--es new_checkout true --es variant b --es test_username qa.user@example.com --es test_password S3cret!pass");
    const status = await harness.runNode("session_status", { session: data.session });
    assert.equal(JSON.stringify(status).includes(account.password), false);
  });

  test("a failed Appium session rolls everything back: log stream stopped, device free again", async () => {
    harness = await createHarness({ failSession: true });
    const error = await rejection(harness.runNode("open", OPEN));
    assert.equal(error.kind, "device_unavailable");
    assert.equal(harness.streams[0].child.signalCode, "SIGKILL");
    assert.deepEqual((await harness.runNode("session_status", {})).data.sessions, []);
    const second = await rejection(harness.runNode("open", OPEN));
    assert.notEqual(second.kind, "device_busy", "the lock of the failed open was released");
  });

  test("installs a build from an allowed folder, refuses a path outside it (also through a symlink) and a wrong file type", async () => {
    harness = await createHarness();
    const builds = join(harness.directory, "builds");
    await harness.cleanup();
    harness = await createHarness({ environment: { MOBILE_AUTOMATION_APP_DIRS: builds } });
    await mkdir(builds, { recursive: true });
    await writeFile(join(builds, "shop.apk"), "apk");
    await writeFile(join(harness.directory, "outside.apk"), "apk");
    await symlink(join(harness.directory, "outside.apk"), join(builds, "link.apk"));
    assert.equal((await rejection(harness.runNode("open", { ...OPEN, build: join(harness.directory, "outside.apk") }))).kind, "permission_denied");
    assert.equal((await rejection(harness.runNode("open", { ...OPEN, build: "link.apk" }))).kind, "permission_denied");
    assert.equal((await rejection(harness.runNode("open", { ...OPEN, build: "shop.ipa" }))).kind, "invalid_input");
    assert.equal(harness.spawnCalls.length, 0, "nothing touched the device");
    const { data } = await harness.runNode("open", { ...OPEN, build: "shop.apk" });
    // The build is installed by its real path: on Windows the temporary folder has a short name (RUNNER~1) that resolves to a longer one.
    const realBuilds = await realpath(builds);
    assert.ok(harness.spawnCalls.some((call) => call.args.join(" ") === `-s emulator-5554 install -r -t ${join(realBuilds, "shop.apk")}`));
    await harness.runNode("close", { session: data.session });
  });

  test("a failed install ends the open and frees the device", async () => {
    harness = await createHarness({ responder: androidResponder({ " install ": { stdout: "Performing Streamed Install\nadb: failed to install: INSTALL_FAILED_VERSION_DOWNGRADE\n", exitCode: 1 } }) });
    const builds = join(harness.directory, "builds");
    await harness.cleanup();
    harness = await createHarness({ environment: { MOBILE_AUTOMATION_APP_DIRS: builds }, responder: androidResponder({ " install ": { stdout: "Failure [INSTALL_FAILED_VERSION_DOWNGRADE]\n", exitCode: 1 } }) });
    await mkdir(builds, { recursive: true });
    await writeFile(join(builds, "shop.apk"), "apk");
    const error = await rejection(harness.runNode("open", { ...OPEN, build: "shop.apk" }));
    assert.equal(error.kind, "plugin_error");
    assert.match(error.message, /INSTALL_FAILED_VERSION_DOWNGRADE/);
    assert.equal(harness.appium.requests.some((request) => request.path === "/session"), false);
    assert.notEqual((await rejection(harness.runNode("open", { ...OPEN, build: "shop.apk" }))).kind, "device_busy");
  });

  test("without MOBILE_AUTOMATION_APP_DIRS a build cannot be installed", async () => {
    harness = await createHarness();
    assert.equal((await rejection(harness.runNode("open", { ...OPEN, build: "/etc/x.apk" }))).kind, "permission_denied");
  });

  test("iOS: needs a simulator UDID that exists, passes the Firebase launch arguments and flags, and starts the simulator log stream", async () => {
    const responder = (command, args) => (command === "xcrun" && args[1] === "list" ? { stdout: SIMULATORS } : command === "xcrun" && args.includes("stream") ? { stream: true } : { stdout: "" });
    harness = await createHarness({ responder });
    const udid = "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB";
    assert.equal((await rejection(harness.runNode("open", { platform: "ios", app_id: "com.example.shop" }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("open", { platform: "ios", app_id: "com.example.shop", device: "CCCCCCCC-1111-2222-3333-BBBBBBBBBBBB" }))).kind, "device_unavailable");
    const { data } = await harness.runNode("open", { platform: "ios", app_id: "com.example.shop", device: udid, feature_flags: { new_checkout: "on" } });
    assert.match(data.experimental, /experimental/);
    const create = harness.appium.requests.find((request) => request.path === "/session");
    assert.deepEqual(create.body.capabilities.alwaysMatch["appium:processArguments"], { args: ["-FIRAnalyticsDebugEnabled", "-FIRDebugEnabled", "-new_checkout", "on"] });
    assert.equal(create.body.capabilities.alwaysMatch["appium:automationName"], "XCUITest");
    assert.ok(harness.spawnCalls.some((call) => call.command === "xcrun" && call.args.join(" ").startsWith(`simctl spawn ${udid} log stream --style ndjson`)));
  });
});

describe("device lock", () => {
  test("a second open on the same device fails at once with device_busy, naming the holder; another device is fine", async () => {
    const first = await opened();
    const error = await rejection(harness.runNode("open", OPEN));
    assert.equal(error.kind, "device_busy");
    assert.equal(error.retryable, true);
    assert.match(error.message, new RegExp(first.session));
    const other = await harness.runNode("open", { ...OPEN, device: "emulator-5556" });
    assert.notEqual(other.data.device, first.device);
  });

  test("with lock_wait_seconds the second job queues and gets the device when the first one closes", async () => {
    const first = await opened();
    const waiting = harness.runNode("open", { ...OPEN, lock_wait_seconds: 10 });
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 700));
    await harness.runNode("close", { session: first.session });
    const second = await waiting;
    assert.equal(second.data.device, "emulator-5554");
  });

  test("close frees the device, and closing twice is not an error", async () => {
    const { session } = await opened();
    const closed = await harness.runNode("close", { session });
    assert.equal(closed.data.closed, true);
    assert.equal(closed.data.ended_because, "closed");
    assert.equal((await harness.runNode("close", { session })).data.already_ended, true);
    await harness.runNode("open", OPEN);
  });
});

describe("tap, type, scroll_to, swipe, deeplink, screenshot", () => {
  test("tap finds the element by id on Android (id strategy) and by text (UiSelector), and taps it", async () => {
    const { session } = await opened(OPEN, { elements: new Set(["add_to_cart", 'new UiSelector().text("Buy \\"now\\"")']) });
    await harness.runNode("tap", { session, target: { id: "add_to_cart" } });
    await harness.runNode("tap", { session, target: { text: 'Buy "now"' } });
    const finds = harness.appium.requests.filter((request) => request.path.endsWith("/element"));
    assert.deepEqual(finds.map((request) => request.body.using), ["id", "-android uiautomator"]);
    assert.equal(harness.appium.requests.filter((request) => request.path.endsWith("/click")).length, 2);
  });

  test("tap on an element that never appears is not_found after the timeout", async () => {
    const { session } = await opened();
    const error = await rejection(harness.runNode("tap", { session, target: { id: "missing" }, timeout_seconds: 1 }));
    assert.equal(error.kind, "not_found");
    assert.match(error.message, /id "missing"/);
  });

  test("a target needs exactly one way to find the element", async () => {
    const { session } = await opened();
    for (const target of [{}, { id: "a", text: "b" }, { css: "x" }, { id: "a", match: "contains" }, "a"]) assert.equal((await rejection(harness.runNode("tap", { session, target }))).kind, "invalid_input", JSON.stringify(target));
  });

  test("type sends the text, never returns it, and refuses empty text", async () => {
    const { session } = await opened(OPEN, { elements: new Set(["email"]) });
    const { data } = await harness.runNode("type", { session, target: { id: "email" }, text: "qa@example.com" });
    assert.equal(data.length, 14);
    assert.equal(JSON.stringify(data).includes("qa@example.com"), false);
    const send = harness.appium.requests.find((request) => request.path.endsWith("/value"));
    assert.equal(send.body.text, "qa@example.com");
    assert.ok(harness.appium.requests.some((request) => request.path.endsWith("/clear")));
    assert.equal((await rejection(harness.runNode("type", { session, target: { id: "email" }, text: "" }))).kind, "invalid_input");
  });

  test("scroll_to swipes until the element shows up, and gives not_found when it never does", async () => {
    const { session } = await opened(OPEN, { elements: new Set(["footer"]) });
    harness.appium.state.hiddenUntilSwipes.set("footer", 3);
    const { data } = await harness.runNode("scroll_to", { session, target: { id: "footer" } });
    assert.equal(data.swipes, 3);
    const swipe = harness.appium.requests.find((request) => request.body?.script === "mobile: swipeGesture");
    assert.deepEqual(swipe.body.args[0], { left: 108, top: 480, width: 864, height: 1440, direction: "up", percent: 0.6 });
    const error = await rejection(harness.runNode("scroll_to", { session, target: { id: "nowhere" }, max_swipes: 2 }));
    assert.equal(error.kind, "not_found");
    assert.match(error.message, /after 2 swipes/);
  });

  test("swipe checks the direction", async () => {
    const { session } = await opened();
    await harness.runNode("swipe", { session, direction: "left" });
    assert.equal((await rejection(harness.runNode("swipe", { session, direction: "sideways" }))).kind, "invalid_input");
  });

  test("deeplink runs adb am start with the link single-quoted, on the session's app; a refused link starts nothing", async () => {
    const { session } = await opened();
    await harness.runNode("deeplink", { session, url: "myapp://product/1?utm_source=qa&x=1;y" });
    const call = harness.spawnCalls.at(-1);
    assert.deepEqual(call.args, ["-s", "emulator-5554", "shell", "am", "start", "-W", "-a", "android.intent.action.VIEW", "-d", "'myapp://product/1?utm_source=qa&x=1;y'", "com.example.shop"]);
    const before = harness.spawnCalls.length;
    for (const url of ["myapp://a b", "myapp://x'; reboot; '", "javascript:alert(1)", "file:///etc/passwd", "intent://x#Intent;end", "no scheme", "myapp://x\n"]) assert.equal((await rejection(harness.runNode("deeplink", { session, url }))).kind, "invalid_input", url);
    assert.equal(harness.spawnCalls.length, before);
  });

  test("deeplink reports an app that does not handle the link", async () => {
    harness = await createHarness({ responder: androidResponder({ "am start": { stdout: "Error: Activity not started, unable to resolve Intent\n" } }) });
    const { data } = await harness.runNode("open", OPEN);
    const error = await rejection(harness.runNode("deeplink", { session: data.session, url: "myapp://nothing" }));
    assert.equal(error.kind, "plugin_error");
  });

  test("screenshot saves a PNG with mode 600 in the screenshot folder", async () => {
    const { session } = await opened();
    const { data } = await harness.runNode("screenshot", { session });
    assert.ok(data.path.startsWith(join(harness.directory, "shots")));
    // Windows keeps no owner, group and other bits.
    if (process.platform !== "win32") assert.equal((await stat(data.path)).mode & 0o777, 0o600);
    assert.equal((await readFile(data.path)).subarray(1, 4).toString(), "PNG");
  });
});

describe("capture_events", () => {
  test("returns what the app logged, with parameters, and a cursor that makes the next read return only what came after", async () => {
    const { session, cursor } = await opened();
    harness.streams[0].push(EVENT_LINE);
    await eventually(() => true);
    const first = await harness.runNode("capture_events", { session, cursor, wait_seconds: 2 });
    assert.equal(first.data.count, 1);
    assert.deepEqual(first.data.events[0].params, { item_id: "SKU-1", value: "12.5" });
    assert.equal(first.data.events[0].name, "add_to_cart");
    assert.equal(first.data.untrusted_content, true);
    assert.equal(first.data.cursor, "1");
    harness.streams[0].push(PURCHASE_LINE);
    const second = await harness.runNode("capture_events", { session, cursor: first.data.cursor, wait_seconds: 2 });
    assert.deepEqual(second.data.event_names, ["purchase"]);
    const none = await harness.runNode("capture_events", { session, cursor: second.data.cursor });
    assert.equal(none.data.count, 0);
  });

  test("takes a cursor before a tap and reads after it, filtering by event name pattern", async () => {
    const { session } = await opened(OPEN, { elements: new Set(["buy"]) });
    harness.streams[0].push(EVENT_LINE);
    const before = await harness.runNode("capture_events", { session, wait_seconds: 2 });
    await harness.runNode("tap", { session, target: { id: "buy" } });
    harness.streams[0].push(PURCHASE_LINE);
    const after = await harness.runNode("capture_events", { session, cursor: before.data.cursor, event_name: "purch*", wait_seconds: 2 });
    assert.deepEqual(after.data.events.map((event) => event.name), ["purchase"]);
    assert.equal((await rejection(harness.runNode("capture_events", { session, event_name: "a b" }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("capture_events", { session, cursor: "x" }))).kind, "invalid_input");
  });

  test("next_cursor continues a truncated read", async () => {
    const { session } = await opened();
    for (let index = 0; index < 5; index += 1) harness.streams[0].push(EVENT_LINE.replace("add_to_cart", `event_${index}`));
    await eventually(() => true);
    const page = await harness.runNode("capture_events", { session, max_entries: 2, wait_seconds: 2, min_count: 5 });
    assert.equal(page.data.truncated, true);
    assert.equal(page.data.count, 2);
    const rest = await harness.runNode("capture_events", { session, cursor: page.next_cursor, max_entries: 10 });
    assert.deepEqual(rest.data.events.map((event) => event.name), ["event_2", "event_3", "event_4"]);
  });

  test("tells when the log stream ended (adb died) instead of silently returning nothing", async () => {
    const { session } = await opened();
    harness.streams[0].end(1);
    await eventually(() => true);
    const { data } = await harness.runNode("capture_events", { session, wait_seconds: 1 });
    assert.equal(data.event_stream.running, false);
  });
});

describe("limits, status and agent tools", () => {
  test("a session that reached MOBILE_AUTOMATION_MAX_ACTIONS is closed and frees the device", async () => {
    const { session } = await opened(OPEN, { environment: { MOBILE_AUTOMATION_MAX_ACTIONS: "2" } });
    await harness.runNode("swipe", { session, direction: "up" });
    await harness.runNode("swipe", { session, direction: "up" });
    const error = await rejection(harness.runNode("swipe", { session, direction: "up" }));
    assert.equal(error.kind, "session_expired");
    assert.equal((await rejection(harness.runNode("swipe", { session, direction: "up" }))).kind, "session_expired");
    await harness.runNode("open", OPEN);
  });

  test("an unknown or malformed session is refused", async () => {
    harness = await createHarness();
    assert.equal((await rejection(harness.runNode("tap", { session: "nope", target: { id: "a" } }))).kind, "invalid_input");
    assert.equal((await rejection(harness.runNode("tap", { session: "ma_0123456789abcdef", target: { id: "a" } }))).kind, "session_expired");
  });

  test("MOBILE_AUTOMATION_MAX_SESSIONS caps open sessions", async () => {
    await opened(OPEN, { environment: { MOBILE_AUTOMATION_MAX_SESSIONS: "1" } });
    assert.equal((await rejection(harness.runNode("open", { ...OPEN, device: "emulator-5556" }))).kind, "permission_denied");
  });

  test("session_status lists sessions and, with check_environment, what adb, Appium and xcrun report", async () => {
    harness = await createHarness({ responder: (command, args) => (command === "appium" ? { stdout: args[0] === "--version" ? "2.11.0\n" : JSON.stringify({ uiautomator2: {}, xcuitest: {} }) } : command === "xcrun" ? { error: "ENOENT" } : androidResponder()(command, args)) });
    const { data } = await harness.runNode("session_status", { check_environment: true });
    assert.deepEqual(data.allowed_apps, ["com.example.shop"]);
    assert.equal(data.environment.adb.devices.length, 2);
    assert.equal(data.environment.appium.version, "2.11.0");
    assert.deepEqual(data.environment.appium.drivers, ["uiautomator2", "xcuitest"]);
    assert.equal(data.environment.appium.server_ready, true);
  });

  test("agent tools that act on the app need MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1; reading and open do not; nodes are never gated", async () => {
    const { session } = await opened(OPEN, { elements: new Set(["a"]) });
    for (const [name, args] of [["tap", { target: { id: "a" } }], ["type", { target: { id: "a" }, text: "x" }], ["deeplink", { url: "myapp://x" }], ["scroll_to", { target: { id: "a" } }], ["swipe", { direction: "up" }]]) {
      const error = await rejection(harness.runTool(name, { session, ...args }));
      assert.equal(error.kind, "permission_denied", name);
      assert.match(error.message, /MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1/);
    }
    assert.equal((await harness.runTool("capture_events", { session })).data.count, 0);
    assert.ok((await harness.runTool("session_status", { session })).data.session);
    await harness.cleanup();
    harness = await createHarness({ environment: { MOBILE_AUTOMATION_TOOL_ALLOW_INPUT: "1" }, elements: new Set(["a"]) });
    const { data } = await harness.runTool("open", OPEN);
    await harness.runTool("tap", { session: data.session, target: { id: "a" } });
  });

  test("closing the plugin ends every session, frees the lock and stops the log stream", async () => {
    await opened();
    await harness.definition.closeAllClients();
    assert.equal(harness.streams[0].child.signalCode, "SIGKILL");
    assert.ok(harness.appium.requests.some((request) => request.method === "DELETE"));
  });
});

describe("session timers", () => {
  test("the time limit starts once at open; every action only starts the idle timer again", async () => {
    const created = [];
    const timers = {
      setTimeout: (callback, milliseconds) => {
        const timer = { callback, milliseconds, cleared: false, unref() {} };
        created.push(timer);
        return timer;
      },
      clearTimeout: (timer) => { timer.cleared = true; },
    };
    harness = await createHarness({ dependencies: { timers }, environment: { MOBILE_AUTOMATION_MAX_SESSION_MINUTES: "5", MOBILE_AUTOMATION_SESSION_IDLE_SECONDS: "60" } });
    const { data } = await harness.runNode("open", OPEN);
    await harness.runNode("swipe", { session: data.session, direction: "up" });
    await harness.runNode("swipe", { session: data.session, direction: "up" });
    const sessionTimers = created.filter((timer) => [60000, 300000].includes(timer.milliseconds));
    assert.equal(sessionTimers.filter((timer) => timer.milliseconds === 300000).length, 1, "one time-limit timer");
    assert.equal(sessionTimers.filter((timer) => timer.milliseconds === 300000)[0].cleared, false);
    const idle = sessionTimers.filter((timer) => timer.milliseconds === 60000);
    assert.equal(idle.length, 3);
    assert.deepEqual(idle.map((timer) => timer.cleared), [true, true, false]);
    idle.at(-1).callback();
    await eventually(() => harness.appium.requests.some((request) => request.method === "DELETE"));
    assert.equal((await rejection(harness.runNode("swipe", { session: data.session, direction: "up" }))).kind, "session_expired");
  });

  test("parallel opens cannot pass MOBILE_AUTOMATION_MAX_SESSIONS together", async () => {
    harness = await createHarness({ environment: { MOBILE_AUTOMATION_MAX_SESSIONS: "1" } });
    const results = await Promise.allSettled([harness.runNode("open", OPEN), harness.runNode("open", { ...OPEN, device: "emulator-5556" })]);
    assert.equal(results.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(results.find((result) => result.status === "rejected").reason.kind, "permission_denied");
  });
});
