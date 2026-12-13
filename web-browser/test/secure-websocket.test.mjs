/**
 * The secure-WebSocket variant of page-hardening.mjs.
 *
 * The argument builder is checked without a browser. The behaviour in a page and in a worker is checked in a
 * REAL Chromium against a local server, only when WEB_BROWSER_E2E=1 (like e2e.test.mjs):
 *   WEB_BROWSER_E2E=1 node --test test/secure-websocket.test.mjs
 * No proxy is involved: the wrapper decides before any connection is tried.
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { BLOCKED_GLOBALS, buildHardeningArgument, hardenScopeInPage } from "../lib/page-hardening.mjs";
import { htmlRoute, startLocalServer } from "./local-server.mjs";

const isEnabled = process.env.WEB_BROWSER_E2E === "1";

test("by default WebSocket is removed from every scope", () => {
  const argument = buildHardeningArgument();
  assert.deepEqual(argument.blockedGlobals, BLOCKED_GLOBALS);
  assert.ok(argument.blockedGlobals.includes("WebSocket"));
  assert.equal(argument.allowedWebSocketHosts, null);
});

test("the variant keeps WebSocket but still removes WebSocketStream, WebTransport and WebRTC", () => {
  const argument = buildHardeningArgument({ allowedWebSocketHosts: ["App.Example.com", "*.example.org"] });
  assert.ok(!argument.blockedGlobals.includes("WebSocket"));
  for (const globalName of ["WebSocketStream", "WebSocketError", "WebTransport", "RTCPeerConnection"]) {
    assert.ok(argument.blockedGlobals.includes(globalName), globalName);
  }
  assert.deepEqual(argument.allowedWebSocketHosts, ["app.example.com", "*.example.org"]);
  assert.equal(argument.hardeningSource, hardenScopeInPage.toString());
});

test("an empty allowlist still selects the variant, so no host is allowed", () => {
  assert.deepEqual(buildHardeningArgument({ allowedWebSocketHosts: [] }).allowedWebSocketHosts, []);
});

describe("secure WebSocket variant (real Chromium)", { skip: isEnabled ? false : "set WEB_BROWSER_E2E=1 to run" }, () => {
  let browser;
  let site;

  before(async () => {
    const { chromium } = await import("playwright");
    browser = await chromium.launch({ headless: true });
    site = await startLocalServer({ "/": htmlRoute("<title>ws</title><p>page</p>") });
  });

  after(async () => {
    await browser?.close();
    await site?.close();
  });

  async function openHardenedPage(options) {
    const context = await browser.newContext();
    await context.addInitScript(hardenScopeInPage, buildHardeningArgument(options));
    const page = await context.newPage();
    await page.goto(`${site.origin}/`);
    return { page, close: () => context.close() };
  }

  // Runs in the page: reports what constructing a WebSocket does, never waiting for a connection.
  const tryConstruct = (url) =>
    `(() => { try { const socket = new WebSocket(${JSON.stringify(url)}); socket.onerror = () => {}; socket.close(); return "constructed"; } catch (error) { return error.name; } })()`;

  test("only wss: to a listed host can be constructed", async () => {
    const { page, close } = await openHardenedPage({ allowedWebSocketHosts: ["app.example.com", "*.example.org"] });
    try {
      assert.equal(await page.evaluate(tryConstruct("wss://app.example.com/live")), "constructed");
      assert.equal(await page.evaluate(tryConstruct("wss://eu.example.org/live")), "constructed");
      assert.equal(await page.evaluate(tryConstruct("ws://app.example.com/live")), "SecurityError", "plaintext ws is refused");
      assert.equal(await page.evaluate(tryConstruct("wss://other.example.com/live")), "SecurityError", "an unlisted host is refused");
      assert.equal(await page.evaluate(tryConstruct("wss://example.org/live")), "SecurityError", "a wildcard does not cover the apex");
      assert.equal(await page.evaluate(tryConstruct("wss://evilexample.org/live")), "SecurityError", "a wildcard needs a dot boundary");
      assert.equal(await page.evaluate(tryConstruct("wss://user:secret@app.example.com/live")), "SecurityError", "credentials in the URL are refused");
      assert.equal(await page.evaluate(tryConstruct("wss://127.0.0.1/live")), "SecurityError");
      assert.equal(await page.evaluate(tryConstruct("http://app.example.com/live")), "SecurityError", "http maps to ws, which is refused");
    } finally {
      await close();
    }
  });

  test("the other realtime APIs stay removed in the variant", async () => {
    const { page, close } = await openHardenedPage({ allowedWebSocketHosts: ["app.example.com"] });
    try {
      const types = await page.evaluate(() => ({ stream: typeof WebSocketStream, transport: typeof WebTransport, peer: typeof RTCPeerConnection, socket: typeof WebSocket }));
      assert.deepEqual(types, { stream: "undefined", transport: "undefined", peer: "undefined", socket: "function" });
    } finally {
      await close();
    }
  });

  test("the wrapper holds inside workers and cannot be bypassed through the prototype", async () => {
    const { page, close } = await openHardenedPage({ allowedWebSocketHosts: ["app.example.com"] });
    try {
      const results = await page.evaluate(async (probeSource) => {
        const workerUrl = URL.createObjectURL(new Blob([probeSource], { type: "text/javascript" }));
        const worker = new Worker(workerUrl);
        const fromWorker = await new Promise((resolve) => {
          worker.onmessage = (message) => resolve(message.data);
          worker.postMessage("go");
        });
        const viaPrototype = (() => {
          try {
            const socket = new (Object.getPrototypeOf(new WebSocket("wss://app.example.com/a")).constructor)("wss://other.example.com/a");
            socket.close();
            return "constructed";
          } catch (error) {
            return error.name;
          }
        })();
        const viaFrame = (() => {
          const frame = document.createElement("iframe");
          document.body.append(frame);
          try {
            new frame.contentWindow.WebSocket("wss://other.example.com/a").close();
            return "constructed";
          } catch (error) {
            return error.name;
          }
        })();
        return { fromWorker, viaPrototype, viaFrame };
      }, `onmessage = () => { const outcome = {}; for (const url of ["wss://app.example.com/a", "wss://other.example.com/a", "ws://app.example.com/a"]) { try { const socket = new WebSocket(url); socket.onerror = () => {}; socket.close(); outcome[url] = "constructed"; } catch (error) { outcome[url] = error.name; } } postMessage(outcome); };`);
      assert.deepEqual(results.fromWorker, { "wss://app.example.com/a": "constructed", "wss://other.example.com/a": "SecurityError", "ws://app.example.com/a": "SecurityError" });
      assert.equal(results.viaPrototype, "SecurityError");
      assert.equal(results.viaFrame, "SecurityError");
    } finally {
      await close();
    }
  });
});
