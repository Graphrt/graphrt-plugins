/**
 * Against a real Android emulator or device: real adb, real logcat, a fake Appium server (Appium itself is not needed
 * to check the adb half: the Firebase switches, the log stream and the log format).
 *
 * Skipped unless MOBILE_AUTOMATION_LIVE_ANDROID names the adb serial of a running emulator, e.g.
 *   MOBILE_AUTOMATION_LIVE_ANDROID=emulator-5554 node --test test/live-android.test.mjs
 * and, when adb is not on PATH, MOBILE_AUTOMATION_ADB_BINARY=/path/to/adb.
 * The test only writes system properties and log lines, and opens a link in com.android.settings.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { afterEach, describe, test } from "node:test";
import { createHarness, eventually, rejection } from "./helpers.mjs";

const serial = process.env.MOBILE_AUTOMATION_LIVE_ANDROID;
const adb = process.env.MOBILE_AUTOMATION_ADB_BINARY ?? "adb";
const APP = "com.android.settings";
let harness;
afterEach(async () => {
  await harness?.cleanup();
  harness = undefined;
});

const deviceShell = (...args) => spawnSync(adb, ["-s", serial, "shell", ...args], { encoding: "utf8" }).stdout.trim();

describe("a real Android device", { skip: !serial && "set MOBILE_AUTOMATION_LIVE_ANDROID to an adb serial" }, () => {
  test("open switches Firebase debug mode on, and capture_events reads real logcat lines written by `adb shell log`", async () => {
    harness = await createHarness({ dependencies: { spawn }, environment: { MOBILE_AUTOMATION_ALLOWED_APPS: APP, MOBILE_AUTOMATION_ADB_BINARY: adb } });
    const { data } = await harness.runNode("open", { platform: "android", app_id: APP, device: serial });
    assert.equal(deviceShell("getprop", "debug.firebase.analytics.app"), APP);
    assert.equal(deviceShell("getprop", "log.tag.FA"), "VERBOSE");
    const before = await harness.runNode("capture_events", { session: data.session });
    // The format below is what Firebase prints; `log -t` makes logcat show it under the same tags, in the real threadtime layout.
    deviceShell("log", "-t", "FA-SVC", "-p", "v", "'Logging event: origin=app,name=add_to_cart,params=Bundle[{item_id=SKU-1, item_name=Kopi Susu, Gula, value=12.5, firebase_event_origin(_o)=app}]'");
    deviceShell("log", "-t", "FA", "-p", "d", "'something else that is not an event'");
    deviceShell("log", "-t", "OtherTag", "-p", "i", "'Logging event: origin=app,name=not_firebase,params=Bundle[{a=b}]'");
    const read = await harness.runNode("capture_events", { session: data.session, cursor: before.data.cursor, wait_seconds: 15 });
    assert.deepEqual(read.data.events.map((event) => event.name), ["add_to_cart"]);
    assert.deepEqual(read.data.events[0].params, { item_id: "SKU-1", item_name: "Kopi Susu, Gula", value: "12.5", firebase_event_origin: "app" });
    assert.match(read.data.events[0].time_text, /^\d\d-\d\d \d\d:\d\d:\d\d\.\d{3}$/);
    await harness.runNode("close", { session: data.session });
  });

  test("a second job on the same real device is refused while the first holds it", async () => {
    harness = await createHarness({ dependencies: { spawn }, environment: { MOBILE_AUTOMATION_ALLOWED_APPS: APP, MOBILE_AUTOMATION_ADB_BINARY: adb } });
    await harness.runNode("open", { platform: "android", app_id: APP, device: serial });
    assert.equal((await rejection(harness.runNode("open", { platform: "android", app_id: APP, device: serial }))).kind, "device_busy");
  });

  test("deeplink reports the real `Error: Activity not started` that adb prints (exit code 0) for a link no activity handles", async () => {
    harness = await createHarness({ dependencies: { spawn }, environment: { MOBILE_AUTOMATION_ALLOWED_APPS: APP, MOBILE_AUTOMATION_ADB_BINARY: adb } });
    const { data } = await harness.runNode("open", { platform: "android", app_id: APP, device: serial });
    const error = await rejection(harness.runNode("deeplink", { session: data.session, url: "zz-no-such-scheme://nothing/here?a=1&b=2;c" }));
    assert.equal(error.kind, "plugin_error");
    assert.match(error.message, /not opened/);
  });

  test("the plugin's log stream really stops at close (no adb logcat left behind)", async () => {
    harness = await createHarness({ dependencies: { spawn }, environment: { MOBILE_AUTOMATION_ALLOWED_APPS: APP, MOBILE_AUTOMATION_ADB_BINARY: adb } });
    const { data } = await harness.runNode("open", { platform: "android", app_id: APP, device: serial });
    const running = () => spawnSync("pgrep", ["-f", "--", `-s ${serial} logcat -v threadtime -s FA:V FA-SVC:V`], { encoding: "utf8" }).stdout.trim().split("\n").filter(Boolean).length;
    assert.ok(running() >= 1);
    await harness.runNode("close", { session: data.session });
    await eventually(() => running() === 0, { timeoutMs: 5000 });
  });
});
