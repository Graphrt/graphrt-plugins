/**
 * Test doubles: a fake `spawn` that plays adb / xcrun / appium, and a fake Appium server on a loopback port.
 * No real device, emulator or Appium is involved.
 */
import { EventEmitter } from "node:events";
import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";

export const ANDROID_DEVICES = "List of devices attached\nemulator-5554          device product:sdk_gphone model:Pixel_6 device:emu64 transport_id:1\nemulator-5556          device product:sdk_gphone model:Pixel_7 device:emu64 transport_id:2\n";
export const SIMULATORS = JSON.stringify({ devices: { "com.apple.CoreSimulator.SimRuntime.iOS-17-5": [{ udid: "AAAAAAAA-1111-2222-3333-BBBBBBBBBBBB", name: "iPhone 15", state: "Booted", isAvailable: true }] } });
export const PNG_BASE64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]).toString("base64");

/**
 * A fake spawn. `respond(command, args)` returns `{stdout, stderr, exitCode}` for a program that runs to completion, or
 * `{stream: true}` for a long-lived one; the child of a stream is kept in `streams` so a test can push lines into it.
 *
 * @param respond - Decides what each command does (function)
 * @returns `{spawn, calls, streams}` (object)
 */
export function createFakeSpawn(respond) {
  const calls = [];
  const streams = [];
  const spawn = (command, args, options) => {
    calls.push({ command, args, options });
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.exitCode = null;
    child.signalCode = null;
    child.kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.signalCode = "SIGKILL";
      setImmediate(() => child.emit("close", null, "SIGKILL"));
    };
    const reply = respond(command, args) ?? { exitCode: 0, stdout: "" };
    if (reply.error) {
      setImmediate(() => child.emit("error", Object.assign(new Error("spawn failed"), { code: reply.error })));
    } else if (reply.stream) {
      streams.push({ command, args, push: (line) => child.stdout.write(`${line}\n`), end: (exitCode = 1) => { child.exitCode = exitCode; child.emit("close", exitCode, null); }, child });
    } else {
      setImmediate(() => {
        if (reply.stdout) child.stdout.write(reply.stdout);
        if (reply.stderr) child.stderr.write(reply.stderr);
        child.exitCode = reply.exitCode ?? 0;
        child.emit("close", child.exitCode, null);
      });
    }
    return child;
  };
  return { spawn, calls, streams };
}

/** The responses of an Android emulator that works: devices, install, setprop, logcat, am start and the log stream. */
export function androidResponder(overrides = {}) {
  return (command, args) => {
    const line = args.join(" ");
    for (const [pattern, reply] of Object.entries(overrides)) if (line.includes(pattern)) return reply;
    if (command !== "adb") return { exitCode: 0, stdout: "" };
    if (line === "devices -l") return { stdout: ANDROID_DEVICES };
    if (line.includes("logcat -v threadtime")) return { stream: true };
    if (line.includes(" install ")) return { stdout: "Performing Streamed Install\nSuccess\n" };
    if (line.includes("am start")) return { stdout: "Starting: Intent { act=android.intent.action.VIEW dat=myapp://product/1 }\nStatus: ok\n" };
    return { stdout: "" };
  };
}

/**
 * A fake Appium server on 127.0.0.1. `elements` is the set of locator values that exist on the "screen"; a request
 * to find another value answers `no such element`. Every request is recorded in `requests`.
 *
 * @param options - `{elements, failSession, onClick}` (object)
 * @returns `{url, requests, elements, close()}` (Promise<object>)
 */
export async function startFakeAppium({ elements = new Set(), failSession = false, onClick = () => {} } = {}) {
  const requests = [];
  const state = { sessionCounter: 0, elements: new Set(elements), hiddenUntilSwipes: new Map(), swipes: 0 };
  const server = createServer((request, response) => {
    const chunks = [];
    request.on("data", (chunk) => chunks.push(chunk));
    request.on("end", () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      requests.push({ method: request.method, path: request.url, body });
      const reply = (status, value) => {
        response.writeHead(status, { "content-type": "application/json" });
        response.end(JSON.stringify({ value }));
      };
      const path = request.url;
      if (path === "/status") return reply(200, { ready: true, build: { version: "2.0.0" } });
      if (path === "/session" && request.method === "POST") {
        if (failSession) return reply(500, { error: "session not created", message: "Could not start the driver\nstack..." });
        state.sessionCounter += 1;
        return reply(200, { sessionId: `appium-${state.sessionCounter}`, capabilities: body.capabilities.alwaysMatch });
      }
      if (/^\/session\/[^/]+$/.test(path) && request.method === "DELETE") return reply(200, null);
      if (path.endsWith("/element") && request.method === "POST") {
        const hiddenUntil = state.hiddenUntilSwipes.get(body.value);
        const exists = state.elements.has(body.value) && (hiddenUntil === undefined || state.swipes >= hiddenUntil);
        return exists ? reply(200, { "element-6066-11e4-a52e-4f735466cecf": `el-${body.value}` }) : reply(404, { error: "no such element", message: "An element could not be located" });
      }
      if (path.endsWith("/click")) onClick(path);
      if (path.endsWith("/window/rect")) return reply(200, { x: 0, y: 0, width: 1080, height: 2400 });
      if (path.endsWith("/execute/sync")) {
        if (body.script === "mobile: swipeGesture" || body.script === "mobile: swipe") state.swipes += 1;
        return reply(200, null);
      }
      if (path.endsWith("/screenshot")) return reply(200, PNG_BASE64);
      return reply(200, null);
    });
  });
  await new Promise((resolvePromise) => server.listen(0, "127.0.0.1", resolvePromise));
  return {
    url: `http://127.0.0.1:${server.address().port}`,
    requests,
    state,
    close: () => new Promise((resolvePromise) => { server.closeAllConnections?.(); server.close(resolvePromise); }),
  };
}

/**
 * A harness around the real definition with the fake spawn and a real Appium client talking to the fake server.
 *
 * @param options - `{responder, elements, environment, appium}` (object)
 * @returns `{run, runNode, runTool, spawnCalls, streams, appium, directory, definition, cleanup}` (Promise<object>)
 */
export async function createHarness({ responder = androidResponder(), elements, environment = {}, failSession = false, dependencies = {} } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "mobile-automation-test-"));
  const appium = await startFakeAppium({ elements, failSession });
  const fake = createFakeSpawn(responder);
  const definition = createPluginDefinition({ spawn: fake.spawn, ...dependencies });
  const runner = createOperationRunner(definition, {
    MOBILE_AUTOMATION_ALLOWED_APPS: "com.example.shop",
    MOBILE_AUTOMATION_APPIUM_URL: appium.url,
    MOBILE_AUTOMATION_STATE_DIR: join(directory, "state"),
    MOBILE_AUTOMATION_SCREENSHOT_DIR: join(directory, "shots"),
    HOME: directory,
    ...environment,
  });
  const run = (name, args, { source = "node", signal } = {}) => runner(name, args, { source, signal });
  return {
    definition,
    run,
    runNode: (name, args) => run(name, args, { source: "node" }),
    runTool: (name, args) => run(name, args, { source: "tool" }),
    spawnCalls: fake.calls,
    streams: fake.streams,
    appium,
    directory,
    async cleanup() {
      await definition.closeAllClients();
      await appium.close();
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** Runs a promise and returns the PluginError it rejects with (or fails the test when it resolves). */
export async function rejection(promise) {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("expected the operation to be refused, but it succeeded");
}

/** Waits until a condition holds (the fake log stream is read asynchronously). */
export async function eventually(condition, { timeoutMs = 2000 } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("condition not met in time");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
}
