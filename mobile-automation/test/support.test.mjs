import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, test } from "node:test";
import { createAppiumClient, mapWebDriverError } from "../lib/appium-client.mjs";
import { createDeviceLocks } from "../lib/device-lock.mjs";
import { parseAdbDevices, parseSimctlDevices, pickAndroidDevice, pickSimulator } from "../lib/devices.mjs";
import { createEventBuffer, parseCursor } from "../lib/event-buffer.mjs";
import { ANDROID_DEVICES, SIMULATORS } from "./helpers.mjs";

const directories = [];
afterEach(async () => {
  await Promise.all(directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })));
});
const makeDirectory = async () => {
  const directory = await mkdtemp(join(tmpdir(), "mobile-automation-unit-"));
  directories.push(directory);
  return directory;
};

describe("event buffer", () => {
  const parsed = (name) => ({ time_text: "t", tag: "FA", event: { name, origin: "app", params: { a: "1" } } });

  test("numbers events, reads after a cursor, filters by name and pages with next_cursor", () => {
    const buffer = createEventBuffer({ now: () => new Date("2026-12-16T03:00:00Z") });
    for (const name of ["a_one", "b_two", "a_three"]) buffer.add(parsed(name));
    assert.equal(buffer.head(), 3);
    const all = buffer.read();
    assert.deepEqual(all.events.map((event) => event.sequence), [1, 2, 3]);
    assert.equal(all.events[0].received_at, "2026-12-16T03:00:00.000Z");
    assert.equal(all.cursor, "3");
    assert.deepEqual(buffer.read({ cursor: "1", eventName: "a_*" }).events.map((event) => event.name), ["a_three"]);
    const page = buffer.read({ maxEntries: 1 });
    assert.equal(page.truncated, true);
    assert.equal(page.next_cursor, "1");
    assert.deepEqual(buffer.read({ cursor: page.next_cursor }).events.map((event) => event.name), ["b_two", "a_three"]);
    assert.equal(buffer.read({ cursor: "3" }).events.length, 0);
  });

  test("keeps the newest events and reports that older ones were dropped", () => {
    const buffer = createEventBuffer({ capacity: 3 });
    for (let index = 0; index < 5; index += 1) buffer.add(parsed(`e${index}`));
    const read = buffer.read({ cursor: "0" });
    assert.deepEqual(read.events.map((event) => event.name), ["e2", "e3", "e4"]);
    assert.equal(read.dropped, true);
    assert.equal(buffer.read({ cursor: "2" }).dropped, false);
    assert.equal(buffer.read({ cursor: "5" }).dropped, false);
  });

  test("an event name pattern is only letters, digits, _ and *; a cursor only digits", () => {
    const buffer = createEventBuffer();
    for (const eventName of ["a.b", "(x)", "a b", "x".repeat(101)]) assert.throws(() => buffer.read({ eventName }), /event_name/);
    for (const cursor of ["-1", "1.5", "abc", "1".repeat(13)]) assert.throws(() => parseCursor(cursor), /cursor/);
    assert.equal(parseCursor(undefined), 0);
  });
});

describe("device lock", () => {
  const options = (directory, extra = {}) => ({ directory, staleMs: 60000, ...extra });

  test("a second acquire fails with device_busy that names the holder; release frees the device", async () => {
    const locks = createDeviceLocks(options(await makeDirectory()));
    const first = await locks.acquire({ platform: "android", device: "emulator-5554", session: "ma_1" });
    const error = await locks.acquire({ platform: "android", device: "emulator-5554", session: "ma_2" }).catch((caught) => caught);
    assert.equal(error.kind, "device_busy");
    assert.match(error.message, /ma_1/);
    assert.equal((await locks.peek("android", "emulator-5554")).session, "ma_1");
    await locks.acquire({ platform: "ios", device: "emulator-5554", session: "ma_3" });
    await first.release();
    assert.equal(await locks.peek("android", "emulator-5554"), null);
    await locks.acquire({ platform: "android", device: "emulator-5554", session: "ma_4" });
  });

  test("a lock of a process that is gone, or with an old heartbeat, is taken over; a live one is not", async () => {
    const directory = await makeDirectory();
    let clock = 1_000_000;
    let alive = true;
    const locks = createDeviceLocks(options(directory, { now: () => clock, isProcessAlive: () => alive, pid: 111 }));
    await locks.acquire({ platform: "android", device: "d1", session: "ma_old" });
    clock += 30000;
    assert.equal((await locks.acquire({ platform: "android", device: "d1", session: "ma_new" }).catch((caught) => caught)).kind, "device_busy");
    alive = false;
    await locks.acquire({ platform: "android", device: "d1", session: "ma_after_crash" });
    alive = true;
    clock += 61000;
    await locks.acquire({ platform: "android", device: "d1", session: "ma_after_stale" });
  });

  test("touch keeps a lock alive past the stale time", async () => {
    let clock = 1_000_000;
    const locks = createDeviceLocks(options(await makeDirectory(), { now: () => clock, isProcessAlive: () => true }));
    const handle = await locks.acquire({ platform: "android", device: "d1", session: "ma_1" });
    clock += 50000;
    await handle.touch();
    clock += 50000;
    assert.equal((await locks.acquire({ platform: "android", device: "d1", session: "ma_2" }).catch((caught) => caught)).kind, "device_busy");
  });

  test("a waiting job gets the device as soon as it is released, and gives up with device_busy after the wait", async () => {
    const locks = createDeviceLocks(options(await makeDirectory()));
    const first = await locks.acquire({ platform: "android", device: "d1", session: "ma_1" });
    const waiting = locks.acquire({ platform: "android", device: "d1", session: "ma_2", waitMs: 5000 });
    setTimeout(() => void first.release(), 100);
    assert.ok(await waiting);
    const gaveUp = await locks.acquire({ platform: "android", device: "d1", session: "ma_3", waitMs: 150 }).catch((caught) => caught);
    assert.equal(gaveUp.kind, "device_busy");
    assert.match(gaveUp.message, /after waiting/);
  });

  test("a stale holder's late release does not free the lock someone else took; a cancelled wait stops", async () => {
    const directory = await makeDirectory();
    let alive = true;
    const locks = createDeviceLocks(options(directory, { isProcessAlive: () => alive }));
    const old = await locks.acquire({ platform: "android", device: "d1", session: "ma_old" });
    alive = false;
    await locks.acquire({ platform: "android", device: "d1", session: "ma_new" });
    alive = true;
    await old.release();
    assert.equal((await locks.peek("android", "d1")).session, "ma_new");
    const controller = new AbortController();
    const waiting = locks.acquire({ platform: "android", device: "d1", session: "ma_x", waitMs: 60000, signal: controller.signal }).catch((caught) => caught);
    setTimeout(() => controller.abort(), 50);
    assert.equal((await waiting).kind, "cancelled");
  });

  test("the lock file is private and a device name cannot escape the lock folder", async () => {
    const directory = await makeDirectory();
    const locks = createDeviceLocks(options(directory));
    await locks.acquire({ platform: "android", device: "../../etc/x:5555", session: "ma_1" });
    const files = await readdir(join(directory, "locks"));
    assert.equal(files.length, 1);
    assert.match(files[0], /^android-[A-Za-z0-9._-]+\.lock$/);
    assert.equal(JSON.parse(await readFile(join(directory, "locks", files[0]), "utf8")).session, "ma_1");
  });
});

describe("device lists", () => {
  test("adb devices -l", () => {
    const devices = parseAdbDevices(`${ANDROID_DEVICES}* daemon started successfully\nR58M123\tunauthorized usb:1-1 transport_id:3\nlocalhost:5555\toffline\n`);
    assert.deepEqual(devices.map((device) => [device.serial, device.state]), [["emulator-5554", "device"], ["emulator-5556", "device"], ["R58M123", "unauthorized"], ["localhost:5555", "offline"]]);
    assert.equal(devices[0].model, "Pixel_6");
    assert.equal(pickAndroidDevice(devices, "emulator-5556"), "emulator-5556");
    assert.throws(() => pickAndroidDevice(devices, "R58M123"), /unauthorized/);
    assert.throws(() => pickAndroidDevice(devices, "nothing"), /No Android device/);
    assert.throws(() => pickAndroidDevice(devices), /Several/);
    assert.throws(() => pickAndroidDevice([], undefined), /No Android device is attached/);
  });

  test("simctl list devices --json", () => {
    const simulators = parseSimctlDevices(SIMULATORS);
    assert.deepEqual(simulators, [{ udid: "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB", name: "iPhone 15", state: "Booted", runtime: "iOS-17-5" }]);
    assert.equal(pickSimulator(simulators, "aaaaaaaa-1111-2222-3333-bbbbbbbbbbbb").name, "iPhone 15");
    assert.throws(() => pickSimulator(simulators, "CCCCCCCC-1111-2222-3333-BBBBBBBBBBBB"), /Physical iPhones/);
    assert.throws(() => parseSimctlDevices("not json"), /not JSON/);
    assert.deepEqual(parseSimctlDevices(JSON.stringify({ devices: { r: [{ udid: "x", isAvailable: false }] } })), []);
  });
});

describe("Appium client", () => {
  async function server(handler) {
    const requests = [];
    const instance = createServer((request, response) => {
      const chunks = [];
      request.on("data", (chunk) => chunks.push(chunk));
      request.on("end", () => {
        requests.push({ method: request.method, url: request.url, body: chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null });
        const [status, body] = handler(request);
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify(body));
      });
    });
    await new Promise((resolvePromise) => instance.listen(0, "127.0.0.1", resolvePromise));
    return { url: `http://127.0.0.1:${instance.address().port}`, requests, close: () => new Promise((resolvePromise) => { instance.closeAllConnections(); instance.close(resolvePromise); }) };
  }

  test("sends W3C requests and unwraps `value`", async () => {
    const fake = await server((request) => (request.url === "/session" ? [200, { value: { sessionId: "s1", capabilities: {} } }] : [200, { value: { "element-6066-11e4-a52e-4f735466cecf": "e1" } }]));
    try {
      const client = createAppiumClient({ baseUrl: fake.url });
      assert.equal((await client.createSession({ platformName: "Android" })).sessionId, "s1");
      assert.deepEqual(fake.requests[0].body, { capabilities: { alwaysMatch: { platformName: "Android" }, firstMatch: [{}] } });
      assert.equal(await client.findElement("s1", "id", "x"), "e1");
      await client.type("s1", "e1", "ab");
      assert.deepEqual(fake.requests.at(-1).body, { text: "ab", value: ["a", "b"] });
    } finally {
      await fake.close();
    }
  });

  test("maps WebDriver errors to plugin errors", () => {
    assert.equal(mapWebDriverError(404, { value: { error: "no such element", message: "x" } }).kind, "not_found");
    assert.equal(mapWebDriverError(404, { value: { error: "invalid session id", message: "gone" } }).kind, "session_expired");
    assert.equal(mapWebDriverError(500, { value: { error: "session not created", message: "no driver\nstack" } }).kind, "device_unavailable");
    const other = mapWebDriverError(500, { value: { error: "unknown error", message: `boom\n${"x".repeat(50)}` } });
    assert.equal(other.kind, "plugin_error");
    assert.equal(other.message.includes("xxxx"), false, "only the first line of the message");
    assert.equal(mapWebDriverError(502, null).kind, "plugin_error");
  });

  test("a server that is not running is setup_required with the hint; a slow one is a timeout; a cancel is cancelled", async () => {
    const client = createAppiumClient({ baseUrl: "http://127.0.0.1:1" });
    const down = await client.windowRect("s1").catch((caught) => caught);
    assert.equal(down.kind, "setup_required");
    assert.match(down.message, /APPIUM_AUTOSTART/);
    const never = createAppiumClient({ baseUrl: "http://127.0.0.1:1", requestTimeoutMs: 50, fetchImpl: (url, init) => new Promise((resolvePromise, rejectPromise) => init.signal.addEventListener("abort", () => rejectPromise(Object.assign(new Error("aborted"), { name: "AbortError" })))) });
    assert.equal((await never.status().catch((caught) => caught)).kind, "timeout");
    const controller = new AbortController();
    const pending = never.windowRect("s1", { signal: controller.signal }).catch((caught) => caught);
    controller.abort();
    assert.equal((await pending).kind, "cancelled");
  });

  test("never follows a redirect", async () => {
    const fake = await server(() => [302, {}]);
    try {
      const client = createAppiumClient({ baseUrl: fake.url, fetchImpl: (url, init) => { assert.equal(init.redirect, "error"); return fetch(url, init); } });
      assert.equal((await client.windowRect("s1").catch((caught) => caught)).kind, "setup_required");
    } finally {
      await fake.close();
    }
  });
});
