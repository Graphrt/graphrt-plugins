import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { DEFAULTS, ENV, resolveSettings } from "../lib/settings.mjs";

describe("recordings folder", () => {
  test("is read from BROWSER_AUTOMATION_RECORDINGS_DIR: absolute or under ~", () => {
    assert.equal(resolveSettings({ HOME: "/home/test", [ENV.recordingsDir]: "/var/rec" }).recordingsDirectory, "/var/rec");
    assert.equal(resolveSettings({ HOME: "/home/test", [ENV.recordingsDir]: "~/rec" }).recordingsDirectory, join("/home/test", "rec"));
    assert.equal(resolveSettings({ HOME: "/home/test", [ENV.recordingsDir]: "  " }).recordingsDirectory, null);
    assert.throws(() => resolveSettings({ [ENV.recordingsDir]: "relative/dir" }), (error) => error.kind === "invalid_input");
  });
});

describe("resolveSettings", () => {
  test("defaults follow the spec: closed allowlist, robots respected, fixed limits, tools need an opt-in", () => {
    const settings = resolveSettings({ HOME: "/home/test" });
    assert.deepEqual(settings.allowlist, { exact: [], wildcardSuffixes: [] });
    assert.equal(settings.respectRobots, true);
    assert.equal(settings.toolAllowInput, false);
    assert.equal(settings.strictSubresources, false);
    assert.equal(settings.maxActions, 100);
    assert.equal(settings.maxSessionMs, 10 * 60000);
    assert.equal(settings.sessionIdleMs, 120000);
    assert.equal(settings.maxSessions, 2);
    assert.equal(settings.maxNavigationsPerMinute, 20);
    assert.equal(settings.minActionIntervalMs, 500);
    assert.equal(settings.maxDownloadBytes, 30 * 1024 * 1024);
    assert.equal(settings.auditFile, null);
    assert.equal(settings.recordingsDirectory, null, "a recording is only saved to disk when a folder is named");
    assert.equal(settings.screenshotDirectory, join("/home/test", ".graphrt", "browser-automation", "screenshots"));
    assert.equal(DEFAULTS.maxActions, 100);
  });

  test("reads every documented variable", () => {
    const settings = resolveSettings({
      [ENV.allowedDomains]: "a.example.com",
      [ENV.screenshotDir]: "/var/shots",
      [ENV.respectRobots]: "0",
      [ENV.toolAllowInput]: "1",
      [ENV.maxActions]: "7",
      [ENV.maxSessionMinutes]: "2",
      [ENV.sessionIdleSeconds]: "30",
      [ENV.maxSessions]: "4",
      [ENV.maxNavigationsPerMinute]: "5",
      [ENV.minActionIntervalMs]: "250",
      [ENV.maxDownloadMb]: "3",
      [ENV.auditFile]: "~/audit.jsonl",
      [ENV.strictSubresources]: "yes",
      HOME: "/home/test",
    });
    assert.deepEqual(settings.allowlist.exact, ["a.example.com"]);
    assert.equal(settings.screenshotDirectory, "/var/shots");
    assert.equal(settings.respectRobots, false);
    assert.equal(settings.toolAllowInput, true);
    assert.equal(settings.maxActions, 7);
    assert.equal(settings.maxSessionMs, 120000);
    assert.equal(settings.sessionIdleMs, 30000);
    assert.equal(settings.maxSessions, 4);
    assert.equal(settings.maxNavigationsPerMinute, 5);
    assert.equal(settings.minActionIntervalMs, 250);
    assert.equal(settings.maxDownloadBytes, 3 * 1024 * 1024);
    assert.equal(settings.auditFile, "/home/test/audit.jsonl");
    assert.equal(settings.strictSubresources, true);
  });

  test("profile settings: private state folder under the home, no key by default, no profile offered to agents", () => {
    const settings = resolveSettings({ HOME: "/home/test" });
    assert.equal(settings.stateDirectory, join("/home/test", ".graphrt", "browser-automation", "profiles"));
    assert.equal(settings.sessionKey, null);
    assert.deepEqual(settings.toolProfiles, []);
    const configured = resolveSettings({ HOME: "/home/test", [ENV.stateDir]: "~/states", [ENV.sessionKey]: " abc ", [ENV.toolProfiles]: "dashboard-tugas, kas  dashboard-tugas" });
    assert.equal(configured.stateDirectory, "/home/test/states");
    assert.equal(configured.sessionKey, "abc", "the key is validated when a profile is used, not at start, so other operations keep working");
    assert.deepEqual(configured.toolProfiles, ["dashboard-tugas", "kas"]);
    for (const bad of ["Dashboard", "a_b", "x".repeat(41), "../x"]) {
      assert.throws(() => resolveSettings({ [ENV.toolProfiles]: bad }), (error) => error.kind === "invalid_input" && error.message.includes(ENV.toolProfiles), bad);
    }
    assert.throws(() => resolveSettings({ [ENV.stateDir]: "relative/dir" }), (error) => error.kind === "invalid_input");
  });

  test("the input opt-in is exactly 1: true, yes and 2 do not open it", () => {
    for (const value of ["true", "yes", "2", " ", "0"]) assert.equal(resolveSettings({ [ENV.toolAllowInput]: value }).toolAllowInput, false, value);
  });

  const invalid = [
    [ENV.maxActions, "0"], [ENV.maxActions, "501"], [ENV.maxActions, "1.5"], [ENV.maxActions, "many"],
    [ENV.maxSessions, "5"], [ENV.maxSessionMinutes, "31"], [ENV.minActionIntervalMs, "50"], [ENV.minActionIntervalMs, "9000"],
    [ENV.respectRobots, "maybe"], [ENV.screenshotDir, "relative/dir"], [ENV.auditFile, "audit.jsonl"], [ENV.allowedDomains, "*"],
  ];
  for (const [name, value] of invalid) {
    test(`${name}=${JSON.stringify(value)} is refused with invalid_input`, () => assert.throws(() => resolveSettings({ [name]: value }), (error) => error.kind === "invalid_input" && error.message.includes(name)));
  }

  test("there is no setting for private hosts, timing noise, proxies or the user agent", () => {
    const names = Object.values(ENV).join(" ").toLowerCase();
    for (const forbidden of ["private", "internal", "jitter", "random", "stealth", "proxy", "user_agent", "useragent", "delay", "captcha", "evade", "headless"]) {
      assert.equal(names.includes(forbidden), false, `no setting mentions ${forbidden}`);
    }
  });
});

describe("the browsers folder granted to graphrt's plugin sandbox", () => {
  const grant = "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR";
  const base = { HOME: "/home/someone", GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR: "/srv/w/state", GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR: "/srv/w/shots", GRAPHRT_PLUGIN_BROWSER_AUTOMATION__RECORDINGS_DIR: "/srv/w/rec" };

  test("a folder apart from everything the plugin writes is accepted, also inside the home", () => {
    assert.doesNotThrow(() => resolveSettings({ ...base, [grant]: "/home/someone/.cache/ms-playwright" }));
    assert.doesNotThrow(() => resolveSettings({ ...base, [grant]: "/opt/browsers" }));
    assert.doesNotThrow(() => resolveSettings(base));
  });

  test("a folder that is, holds or sits inside a folder the plugin writes is refused", () => {
    for (const folder of ["/srv/w/state", "/srv/w/state/chromium-1", "/srv/w", "/srv", "/srv/w/shots/x", "/srv/w/rec"]) {
      assert.throws(() => resolveSettings({ ...base, [grant]: folder }), /overlaps/, folder);
    }
    // The default folders count too, when none is granted.
    assert.throws(() => resolveSettings({ HOME: "/home/someone", [grant]: "/home/someone/.graphrt/browser-automation/profiles/chromium-1" }), /overlaps the state folder/);
  });

  test("a symbolic link cannot hide an overlap, and the grants of the sandbox count as well as the plugin's own variables", () => {
    const scratch = mkdtempSync(join(tmpdir(), "ba-links-"));
    try {
      const state = join(scratch, "state");
      const home = join(scratch, "home");
      mkdirSync(state);
      mkdirSync(home);
      symlinkSync(state, join(scratch, "browsers-link"));
      symlinkSync(home, join(scratch, "to-home"));
      const writable = { HOME: home, BROWSER_AUTOMATION_STATE_DIR: state, BROWSER_AUTOMATION_SCREENSHOT_DIR: join(scratch, "shots") };
      assert.throws(() => resolveSettings({ ...writable, [grant]: join(scratch, "browsers-link") }), /overlaps/, "a link to the state folder");
      assert.throws(() => resolveSettings({ ...writable, [grant]: join(scratch, "browsers-link", "chromium-1") }), /overlaps/, "a path through that link");
      assert.throws(() => resolveSettings({ ...writable, [grant]: join(scratch, "to-home") }), /home folder/, "a link to the home folder");
      // The plugin writes where its own variable says, graphrt grants what the grant variable says: both are compared.
      const granted = { ...writable, GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR: join(scratch, "other-state") };
      assert.throws(() => resolveSettings({ ...granted, [grant]: join(scratch, "other-state") }), /overlaps the grant GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR/);
      assert.doesNotThrow(() => resolveSettings({ ...writable, [grant]: join(scratch, "browsers") }));
    } finally {
      rmSync(scratch, { recursive: true, force: true });
    }
  });

  test("the home folder, a folder above it, the root and a relative path are refused", () => {
    for (const folder of ["/home/someone", "/home", "/"]) assert.throws(() => resolveSettings({ ...base, [grant]: folder }), /home folder/, folder);
    assert.throws(() => resolveSettings({ ...base, [grant]: "browsers" }), /absolute/);
  });
});
