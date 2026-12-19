import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browserEnvironment, createBrowserHost, headedBrowserEnvironment, preferBrowsersInsidePlugin } from "../lib/browser-host.mjs";
import { BROWSERS_DIR_GRANT } from "../lib/settings.mjs";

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

describe("Chromium under graphrt's plugin sandbox", () => {
  test("the folder granted for the browsers is where Playwright looks, unless the person chose another", () => {
    const granted = { [BROWSERS_DIR_GRANT]: "/srv/browsers" };
    assert.equal(preferBrowsersInsidePlugin(granted), true);
    assert.equal(granted.PLAYWRIGHT_BROWSERS_PATH, "/srv/browsers");
    const chosen = { [BROWSERS_DIR_GRANT]: "/srv/browsers", PLAYWRIGHT_BROWSERS_PATH: "/own" };
    assert.equal(preferBrowsersInsidePlugin(chosen), false);
    assert.equal(chosen.PLAYWRIGHT_BROWSERS_PATH, "/own");
    const relative = { [BROWSERS_DIR_GRANT]: "relative/dir" };
    preferBrowsersInsidePlugin(relative);
    assert.notEqual(relative.PLAYWRIGHT_BROWSERS_PATH, "relative/dir", "a relative grant is never used");
  });

  test("Chromium never inherits the key of the saved logins, headless or visible", () => {
    const environment = { PATH: "/bin", BROWSER_AUTOMATION_SESSION_KEY: "SECRET-KEY-SENTINEL", DISPLAY: ":99" };
    assert.deepEqual(browserEnvironment(environment), { PATH: "/bin", DISPLAY: ":99" });
    assert.equal("BROWSER_AUTOMATION_SESSION_KEY" in browserEnvironment(environment), false);
    assert.equal("BROWSER_AUTOMATION_SESSION_KEY" in environment, true, "the plugin's own environment is not changed");
  });

  test("a visible window gets its own home inside the granted folder, and headless gets nothing", async () => {
    const scratch = await mkdtemp(join(tmpdir(), "ba-home-"));
    try {
      const home = join(scratch, "state", "chromium-home");
      const environment = headedBrowserEnvironment(home, { PATH: "/bin", HOME: "/home/someone" });
      assert.equal(environment.HOME, home);
      assert.equal(environment.XDG_CONFIG_HOME, join(home, ".config"));
      assert.equal(environment.XDG_CACHE_HOME, join(home, ".cache"));
      assert.equal(environment.XDG_DATA_HOME, join(home, ".local", "share"));
      assert.equal(environment.PATH, "/bin", "the rest of the environment is kept");
      assert.equal(((await stat(home)).mode & 0o777), 0o700);
      assert.equal(headedBrowserEnvironment(null, { HOME: "/home/someone" }), null);
    } finally {
      await rm(scratch, { recursive: true, force: true });
    }
  });
});
