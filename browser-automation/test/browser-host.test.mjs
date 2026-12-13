import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createBrowserHost } from "../lib/browser-host.mjs";

function createFakeTimers() {
  const pending = [];
  return {
    pending,
    setTimeout: (callback, delay) => {
      const handle = { callback, delay, cleared: false, unref() {} };
      pending.push(handle);
      return handle;
    },
    clearTimeout: (handle) => {
      if (handle) handle.cleared = true;
    },
    fire: () => pending.filter((handle) => !handle.cleared).forEach((handle) => { handle.cleared = true; handle.callback(); }),
  };
}

function createFakeBrowser() {
  const browser = { closed: false, contexts: 0, handlers: {}, isConnected: () => !browser.closed, version: () => "131.0.0.0", on: (name, handler) => (browser.handlers[name] = handler), newContext: async () => ({ id: ++browser.contexts }), close: async () => { browser.closed = true; } };
  return browser;
}

describe("createBrowserHost", () => {
  test("launches once for concurrent first calls and relaunches after the browser disconnects", async () => {
    const launched = [];
    const host = createBrowserHost({ launchBrowser: async () => { const browser = createFakeBrowser(); launched.push(browser); return browser; }, timers: createFakeTimers() });
    await Promise.all([host.newContext({}), host.newContext({})]);
    assert.equal(launched.length, 1);
    launched[0].closed = true;
    launched[0].handlers.disconnected();
    await host.newContext({});
    assert.equal(launched.length, 2);
    await host.close();
    assert.equal(host.isOpen(), false);
  });

  test("closes the browser a little after the last session ends, unless a new session arrives first", async () => {
    const timers = createFakeTimers();
    const browser = createFakeBrowser();
    const host = createBrowserHost({ launchBrowser: async () => browser, timers, lingerMs: 15000 });
    await host.newContext({});
    host.noteSessionCount(1);
    assert.equal(timers.pending.length, 0, "nothing is scheduled while a session lives");
    host.noteSessionCount(0);
    assert.equal(timers.pending[0].delay, 15000);
    await host.newContext({});
    assert.equal(timers.pending[0].cleared, true, "a new session cancels the pending close");
    host.noteSessionCount(0);
    timers.fire();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(browser.closed, true);
  });

  test("a missing Playwright or Chromium is setup_required with the install command", async () => {
    const host = createBrowserHost({ launchBrowser: async () => { throw new Error("browserType.launch: Executable doesn't exist at /x"); }, timers: createFakeTimers() });
    await assert.rejects(host.newContext({}), (error) => error.kind === "setup_required" && /npx playwright install chromium/.test(error.message));
    const other = createBrowserHost({ launchBrowser: async () => { throw new Error("boom\nsecond line"); }, timers: createFakeTimers() });
    await assert.rejects(other.newContext({}), (error) => error.kind === "browser_error" && error.message === "Failed to start the browser: boom");
  });
});
