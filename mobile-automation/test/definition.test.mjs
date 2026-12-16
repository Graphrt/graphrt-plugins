import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildManifest } from "../lib/shared/operations.mjs";
import { createPluginDefinition, PLUGIN_VERSION } from "../definition.mjs";
import { installShutdownHandlers } from "../lib/shutdown.mjs";
import { ENV } from "../lib/settings.mjs";
import { EventEmitter } from "node:events";

const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));
const definition = createPluginDefinition();
const OPERATIONS = ["open", "close", "session_status", "deeplink", "tap", "type", "scroll_to", "swipe", "screenshot", "capture_events"];
const INPUT_OPERATIONS = ["deeplink", "tap", "type", "scroll_to", "swipe"];

describe("manifest", () => {
  const manifest = buildManifest(definition);

  test("lists every operation as a node and a tool", () => {
    assert.deepEqual(manifest.nodes.map((node) => node.kind), OPERATIONS.map((name) => `mobile-automation.${name}`));
    assert.deepEqual(manifest.tools.map((tool) => tool.name), OPERATIONS);
  });

  test("is experimental, at the graphrt release that introduced tool effects (0.7.0), not a 1.0.0 placeholder; the version matches package.json", async () => {
    assert.equal(manifest.min_graphrt_version, "0.7.0");
    assert.match(PLUGIN_VERSION, /^0\.1\.0-experimental\.\d+$/);
    assert.equal(JSON.parse(await readFile(join(pluginDirectory, "package.json"), "utf8")).version, PLUGIN_VERSION);
    assert.equal(JSON.parse(await readFile(join(pluginDirectory, "graphrt-plugin.json"), "utf8")).version, PLUGIN_VERSION);
    const status = JSON.parse(await readFile(join(pluginDirectory, "..", "plugin-status.json"), "utf8"));
    assert.equal(status["mobile-automation"].status, "experimental");
  });

  test("classifies every tool: taps, typing and deep links are write and send, scrolling and swiping write, reads read", () => {
    const effects = Object.fromEntries(manifest.tools.map((tool) => [tool.name, tool.effects]));
    for (const name of ["deeplink", "tap", "type"]) assert.deepEqual(effects[name], ["write", "send"], name);
    for (const name of ["open", "scroll_to", "swipe"]) assert.deepEqual(effects[name], ["write"], name);
    for (const name of ["close", "session_status", "screenshot", "capture_events"]) assert.deepEqual(effects[name], ["read"], name);
  });

  test("declares every environment variable it reads and needs the network only for the local Appium server", () => {
    assert.equal(manifest.permissions.network, true);
    for (const name of [...Object.values(ENV), "ANDROID_HOME", "ANDROID_SDK_ROOT", "JAVA_HOME", "DEVELOPER_DIR"]) assert.ok(manifest.permissions.env.includes(name), name);
  });

  test("the generated manifest and operations reference on disk are current", async () => {
    assert.deepEqual(JSON.parse(await readFile(join(pluginDirectory, "graphrt-plugin.json"), "utf8")), JSON.parse(JSON.stringify(manifest)));
    const reference = await readFile(join(pluginDirectory, "OPERATIONS.md"), "utf8");
    for (const name of OPERATIONS) assert.ok(reference.includes(`| \`${name}\` |`), name);
  });

  test("every parameter of every operation has a description, and nodes and tools document the device lock and the opt-in", () => {
    for (const node of manifest.nodes) {
      for (const [name, schema] of Object.entries(node.config_schema.properties)) assert.ok(schema.description, `${node.kind}.${name}`);
    }
    const open = manifest.nodes.find((node) => node.kind === "mobile-automation.open");
    assert.match(open.description, /device_busy/);
    assert.match(open.config_schema.properties.lock_wait_seconds.description, /queue/);
    for (const name of INPUT_OPERATIONS) assert.match(manifest.nodes.find((node) => node.kind === `mobile-automation.${name}`).description, /MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1/, name);
  });
});

describe("files", () => {
  test("both languages of the docs exist and list every operation", async () => {
    for (const file of ["README.md", "README.id.md"]) {
      const text = await readFile(join(pluginDirectory, file), "utf8");
      for (const name of OPERATIONS) assert.ok(text.includes(`\`${name}\``), `${file} mentions ${name}`);
      for (const name of Object.values(ENV)) assert.ok(text.includes(name), `${file} documents ${name}`);
    }
  });

  test("the example workflows only use operations and parameters the plugin has", async () => {
    const manifest = buildManifest(definition);
    const files = (await readdir(pluginDirectory)).filter((name) => name.endsWith(".yaml"));
    assert.ok(files.length >= 3);
    for (const file of files) {
      const text = await readFile(join(pluginDirectory, file), "utf8");
      for (const [, operation] of text.matchAll(/type: mobile-automation\.([a-z_]+)/g)) assert.ok(OPERATIONS.includes(operation), `${file}: ${operation}`);
    }
  });

  test("no source file starts a program except the process runner, and none uses a shell or eval", async () => {
    const offenders = [];
    for (const directory of ["lib", "operations"]) {
      for (const file of await readdir(join(pluginDirectory, directory))) {
        if (!file.endsWith(".mjs")) continue;
        const text = await readFile(join(pluginDirectory, directory, file), "utf8");
        if (/child_process/.test(text) && file !== "process-runner.mjs") offenders.push(`${directory}/${file}: child_process`);
        if (/shell:\s*true|\beval\(|new Function\(|(?<![.\w])(?:exec|execSync|execFile)\(/.test(text)) offenders.push(`${directory}/${file}: shell or eval`);
      }
    }
    assert.deepEqual(offenders, []);
  });
});

describe("shutdown", () => {
  test("a signal or the end of the protocol closes every session once and exits 0", async () => {
    const processObject = new EventEmitter();
    let closed = 0;
    const exits = [];
    const shutdown = installShutdownHandlers({ closeAllClients: async () => { closed += 1; }, processObject, exit: (code) => exits.push(code) });
    processObject.emit("SIGTERM");
    await shutdown("again");
    assert.equal(closed, 1);
    assert.deepEqual(exits, [0]);
  });

  test("a failing close still exits", async () => {
    const exits = [];
    const shutdown = installShutdownHandlers({ closeAllClients: async () => { throw new Error("boom"); }, processObject: new EventEmitter(), exit: (code) => exits.push(code) });
    await shutdown("test");
    assert.deepEqual(exits, [0]);
  });
});
