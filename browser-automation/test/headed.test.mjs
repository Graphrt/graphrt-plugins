/**
 * `headed`, `highlight` and the folder grants: what needs no browser. The behaviour with a real window is in
 * e2e-hostile.test.mjs (a headless stand-in) and e2e-headed.test.mjs (a real window under a screen, opt-in).
 */
import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { describe, test } from "node:test";
import { buildLogRecord } from "../lib/action-log.mjs";
import { FOLDER_GRANTS, resolveSettings } from "../lib/settings.mjs";
import { createHarness, rejection } from "./harness.mjs";

describe("`headed` and `highlight` are for workflow nodes", () => {
  test("an agent tool that asks for a window or a frame is refused before anything is started", async () => {
    const harness = await createHarness({ environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1" } });
    try {
      for (const flags of [{ headed: true }, { highlight: true }, { headed: "true", highlight: "true" }]) {
        const error = await rejection(harness.runTool("open", { url: "http://127.0.0.1:1/", ...flags }));
        assert.equal(error.kind, "permission_denied", JSON.stringify(flags));
        assert.match(error.message, /workflow nodes/);
      }
      assert.equal(harness.definition.operations.find((operation) => operation.name === "open").parameters.properties.headed.default, false);
    } finally {
      await harness.cleanup();
    }
  });
});

describe("the action log", () => {
  const base = { op: "click", session: "a1b2c3d4e5", profile: null, url: "https://x.example/board?q=1", target: "role", result: "ok", durationMs: 12 };

  test("says `headed` and `highlight` only when they are on", () => {
    const quiet = buildLogRecord(base, new Date("2026-12-13T10:00:00Z"));
    assert.equal("headed" in quiet, false);
    assert.equal("highlight" in quiet, false);
    const loud = buildLogRecord({ ...base, headed: true, highlight: true }, new Date("2026-12-13T10:00:00Z"));
    assert.equal(loud.headed, true);
    assert.equal(loud.highlight, true);
    assert.equal(buildLogRecord({ ...base, headed: "yes", highlight: 1 }, new Date()).headed, undefined, "only a real `true` counts");
  });
});

describe("folder grants of the plugin sandbox", () => {
  test("name the three folders in graphrt's own namespace", () => {
    assert.deepEqual(Object.values(FOLDER_GRANTS).sort(), [
      "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__RECORDINGS_DIR",
      "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR",
      "GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR",
    ]);
  });

  test("fill a folder that is not set, and never override one that is", () => {
    const granted = resolveSettings({
      HOME: "/home/someone",
      GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR: "/srv/granted/profiles",
      GRAPHRT_PLUGIN_BROWSER_AUTOMATION__RECORDINGS_DIR: "/srv/granted/recordings",
    });
    assert.equal(granted.stateDirectory, resolve("/srv/granted/profiles"));
    assert.equal(granted.recordingsDirectory, resolve("/srv/granted/recordings"));
    const own = resolveSettings({ HOME: "/home/someone", BROWSER_AUTOMATION_STATE_DIR: "/srv/own", GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR: "/srv/granted/profiles" });
    assert.equal(own.stateDirectory, resolve("/srv/own"));
    const none = resolveSettings({ HOME: "/home/someone" });
    assert.equal(none.stateDirectory, join("/home/someone", ".graphrt", "browser-automation", "profiles"));
    assert.equal(none.recordingsDirectory, null);
  });

  test("a relative grant is refused like a relative folder variable", () => {
    assert.throws(() => resolveSettings({ GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR: "relative/dir" }), /must be absolute/);
  });
});
