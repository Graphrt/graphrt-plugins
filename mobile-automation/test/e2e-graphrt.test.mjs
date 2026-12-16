/**
 * The plugin under the real graphrt: the manifest loads, the example workflows validate and run, and the workflow's
 * node settings (including a test account from the environment) reach the plugin. adb is a script that streams a log file,
 * Appium is a fake server on loopback; nothing real is started. Skipped when `graphrt` is not on PATH.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { appendFile, mkdir, readFile, rm, writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFakeAppium } from "./helpers.mjs";

const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));
const fakeAdb = fileURLToPath(new URL("./fixtures/fake-adb.mjs", import.meta.url));
const hasGraphrt = spawnSync("graphrt", ["--version"], { encoding: "utf8" }).status === 0;
const EVENT = "12-16 10:00:02.456  4242  4301 V FA-SVC : Logging event: origin=app,name=add_to_cart,params=Bundle[{item_id=SKU-1, value=12.5}]\n";

// Asynchronous on purpose: the fake Appium server lives in this process and must keep answering while graphrt runs.
function graphrt(args, environment) {
  return new Promise((resolvePromise) => {
    const child = spawn("graphrt", [...args, "--plugins", pluginDirectory, "--no-default-plugins"], { env: { PATH: process.env.PATH, HOME: environment.HOME, ...environment }, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
    child.once("close", (status) => { clearTimeout(timer); resolvePromise({ status, stdout, stderr }); });
  });
}

describe("graphrt", { skip: !hasGraphrt && "graphrt is not on PATH" }, () => {
  test("every example workflow validates", async () => {
    for (const name of ["analytics-qa.android", "analytics-qa.ios", "analytics-qa-login.android"]) {
      const result = await graphrt(["validate", join(pluginDirectory, `${name}.yaml`)], { HOME: tmpdir() });
      assert.equal(result.status, 0, `${name}: ${result.stdout}${result.stderr}`);
    }
  });

  test("analytics-qa.android.yaml runs end to end: a tap makes the fake app log an event and the workflow answers with it", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mobile-automation-e2e-"));
    const state = join(directory, "state");
    const eventsFile = join(state, "fake-events.log");
    const adbLog = join(state, "fake-adb.log");
    await mkdir(state, { recursive: true });
    await writeFile(eventsFile, "");
    const appium = await startFakeAppium({ elements: new Set(['new UiSelector().text("Add to cart")']), onClick: () => void appendFile(eventsFile, EVENT) });
    try {
      const result = await graphrt(["run", join(pluginDirectory, "analytics-qa.android.yaml"), "-i", "device=emulator-5554", "-i", "app_id=com.example.shop", "-i", "button=Add to cart", "-i", "event_name=add_to_cart"], {
        HOME: directory,
        MOBILE_AUTOMATION_ALLOWED_APPS: "com.example.shop",
        MOBILE_AUTOMATION_ADB_BINARY: fakeAdb,
        MOBILE_AUTOMATION_APPIUM_URL: appium.url,
        MOBILE_AUTOMATION_STATE_DIR: join(directory, "state"),
        MOBILE_AUTOMATION_SCREENSHOT_DIR: join(directory, "shots"),
      });
      assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
      assert.match(result.stdout, /add_to_cart after "Add to cart"/);
      assert.match(result.stdout, /SKU-1/);
      const adbCalls = (await readFile(adbLog, "utf8")).trim().split("\n").map((line) => JSON.parse(line));
      assert.ok(adbCalls.some((call) => call.join(" ") === "-s emulator-5554 shell setprop debug.firebase.analytics.app com.example.shop"));
      assert.ok(appium.requests.some((request) => request.method === "DELETE"), "the session was closed");
    } finally {
      await appium.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("a second workflow on a busy device stops with device_busy, and the first run is not disturbed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mobile-automation-e2e-"));
    const appium = await startFakeAppium();
    const environment = { HOME: directory, MOBILE_AUTOMATION_ALLOWED_APPS: "com.example.shop", MOBILE_AUTOMATION_ADB_BINARY: fakeAdb, MOBILE_AUTOMATION_APPIUM_URL: appium.url, MOBILE_AUTOMATION_STATE_DIR: join(directory, "state") };
    try {
      await mkdir(join(directory, "state", "locks"), { recursive: true });
      await writeFile(join(directory, "state", "locks", "android-emulator-5554.lock"), `${JSON.stringify({ platform: "android", device: "emulator-5554", session: "ma_other", pid: process.pid, acquired_at: new Date().toISOString(), heartbeat_ms: Date.now() })}\n`);
      const flow = join(directory, "open.yaml");
      await writeFile(flow, 'version: "1"\nname: busy\ngraph:\n  nodes:\n    - { id: start, type: start }\n    - { id: open, type: mobile-automation.open, platform: android, device: emulator-5554, app_id: com.example.shop }\n  edges:\n    - { source: start, target: open }\n');
      const result = await graphrt(["run", flow], environment);
      assert.notEqual(result.status, 0);
      assert.match(`${result.stdout}${result.stderr}`, /in use by session ma_other/);
    } finally {
      await appium.close();
      await rm(directory, { recursive: true, force: true });
    }
  });

  test("the test account of a workflow (from the environment) reaches the Appium capabilities, and is not printed", async () => {
    const directory = await mkdtemp(join(tmpdir(), "mobile-automation-e2e-"));
    const builds = join(directory, "builds");
    await mkdir(builds);
    await writeFile(join(builds, "shop-debug.apk"), "apk");
    const appium = await startFakeAppium({ elements: new Set(["login_button", 'new UiSelector().text("Kopi Susu")']) });
    try {
      const environment = {
        HOME: directory,
        QA_USER: "qa@example.com",
        QA_PASSWORD: "Zq9-secret-pw",
        MOBILE_AUTOMATION_ALLOWED_APPS: "com.example.shop",
        MOBILE_AUTOMATION_APP_DIRS: builds,
        MOBILE_AUTOMATION_ADB_BINARY: fakeAdb,
        MOBILE_AUTOMATION_APPIUM_URL: appium.url,
        MOBILE_AUTOMATION_STATE_DIR: join(directory, "state"),
      };
      const flow = ["run", join(pluginDirectory, "analytics-qa-login.android.yaml"), "-i", "device=emulator-5554", "-i", "build=shop-debug.apk"];
      const untrusted = await graphrt(flow, environment);
      assert.notEqual(untrusted.status, 0);
      assert.match(untrusted.stderr, /arrived masked.*--trust-plugin mobile-automation/);
      assert.equal(appium.requests.some((request) => request.path === "/session"), false, "a masked password never starts a session");
      const result = await graphrt([...flow, "--trust-plugin", "mobile-automation"], environment);
      const output = `${result.stdout}\n${result.stderr}`;
      assert.equal(result.status, 0, output);
      assert.equal(output.includes("Zq9-secret-pw"), false, "the password is never printed");
      const create = appium.requests.find((request) => request.path === "/session");
      assert.match(create.body.capabilities.alwaysMatch["appium:optionalIntentArguments"], /--es new_checkout true --es test_username qa@example.com --es test_password Zq9-secret-pw/);
    } finally {
      await appium.close();
      await rm(directory, { recursive: true, force: true });
    }
  });
});
