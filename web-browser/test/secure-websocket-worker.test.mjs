/**
 * The secure-WebSocket variant of page-hardening.mjs inside a worker (see secure-websocket.test.mjs for the page).
 * It is its own file because a test that starts a worker from a Blob URL and a test that opens a WebSocket do not belong in
 * one file for the plugin scan of the official plugins (`graphrt plugin check --profile first-party`). Real Chromium, only
 * when WEB_BROWSER_E2E=1:
 *   WEB_BROWSER_E2E=1 node --test test/secure-websocket-worker.test.mjs
 */
import assert from "node:assert/strict";
import { after, before, describe, test } from "node:test";
import { buildHardeningArgument, hardenScopeInPage } from "../lib/page-hardening.mjs";
import { htmlRoute, startLocalServer } from "./local-server.mjs";

const isEnabled = process.env.WEB_BROWSER_E2E === "1";

describe("secure WebSocket variant in a worker (real Chromium)", { skip: isEnabled ? false : "set WEB_BROWSER_E2E=1 to run" }, () => {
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

  test("the wrapper holds inside workers", async () => {
    const context = await browser.newContext();
    await context.addInitScript(hardenScopeInPage, buildHardeningArgument({ allowedWebSocketHosts: ["app.example.com"] }));
    const page = await context.newPage();
    try {
      await page.goto(`${site.origin}/`);
      const fromWorker = await page.evaluate(async (probeSource) => {
        const workerUrl = URL.createObjectURL(new Blob([probeSource], { type: "text/javascript" }));
        const worker = new Worker(workerUrl);
        return new Promise((resolve) => {
          worker.onmessage = (message) => resolve(message.data);
          worker.postMessage("go");
        });
      }, `onmessage = () => { const outcome = {}; for (const url of ["wss://app.example.com/a", "wss://other.example.com/a", "ws://app.example.com/a"]) { try { const socket = new WebSocket(url); socket.onerror = () => {}; socket.close(); outcome[url] = "constructed"; } catch (error) { outcome[url] = error.name; } } postMessage(outcome); };`);
      assert.deepEqual(fromWorker, { "wss://app.example.com/a": "constructed", "wss://other.example.com/a": "SecurityError", "ws://app.example.com/a": "SecurityError" });
    } finally {
      await context.close();
    }
  });
});
