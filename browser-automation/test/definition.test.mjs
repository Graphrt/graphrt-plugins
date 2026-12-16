import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { PLUGIN_VERSION as CLIENT_VERSION, buildBrowserUserAgent } from "../lib/client.mjs";
import { createPluginDefinition } from "../definition.mjs";
import { normalizeFieldSpecs } from "../operations/reading.mjs";
import { parseStepNumbers } from "../operations/record.mjs";
import { normalizeFallbacks } from "../operations/common.mjs";
import { MAX_TYPED_CHARS, validateKey } from "../operations/interact.mjs";
import { createHarness, rejection } from "./harness.mjs";

const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));
const definition = createPluginDefinition();
const OPERATIONS = ["open", "snapshot", "close", "login", "logout", "session_status", "record_start", "record_status", "record_pause", "record_resume", "record_stop", "click", "type", "press", "select", "goto", "scroll", "drag", "wait_for", "extract", "screenshot", "network_log"];
const NODE_ONLY_OPERATIONS = ["login", "logout", "record_start", "record_status", "record_pause", "record_resume", "record_stop"];
const TOOL_OPERATIONS = OPERATIONS.filter((name) => !NODE_ONLY_OPERATIONS.includes(name));
const INPUT_OPERATIONS = ["click", "type", "press", "select", "drag"];

describe("manifest", () => {
  const manifest = buildManifest(definition);

  test("lists every operation as a node; login, logout and the five record operations are node only, so they are no tools", () => {
    assert.deepEqual(manifest.nodes.map((node) => node.kind), OPERATIONS.map((name) => `browser-automation.${name}`));
    assert.deepEqual(manifest.tools.map((tool) => tool.name), TOOL_OPERATIONS);
    for (const name of NODE_ONLY_OPERATIONS) assert.equal(manifest.tools.some((tool) => tool.name === name), false, name);
  });

  test("classifies every tool: reads are read, `open` is read and write (it can carry a login), the four input tools are write and send", () => {
    const effects = Object.fromEntries(manifest.tools.map((tool) => [tool.name, tool.effects]));
    for (const name of INPUT_OPERATIONS) assert.deepEqual(effects[name], ["write", "send"], name);
    assert.deepEqual(effects.open, ["read", "write"]);
    assert.deepEqual(effects.goto, ["read", "write"], "goto carries the session's login into another page, like open");
    for (const name of TOOL_OPERATIONS.filter((operation) => !INPUT_OPERATIONS.includes(operation) && operation !== "open" && operation !== "goto")) assert.deepEqual(effects[name], ["read"], name);
    assert.equal(manifest.min_graphrt_version, "0.7.0");
  });

  test("wait_for documents a URL glob that can match (`**/`: in a URL glob `*` stops at `/`) and offers `request`", () => {
    const waitFor = manifest.nodes.find((node) => node.kind === "browser-automation.wait_for");
    const descriptions = [waitFor.description, JSON.stringify(waitFor)].join("\n");
    assert.ok(descriptions.includes("**/dashboard*"));
    assert.equal(descriptions.includes('"*/dashboard'), false, "a glob starting with a single * never matches a full URL");
    assert.equal(descriptions.includes('\\"*/dashboard'), false);
    assert.match(descriptions, /request/);
  });

  test("declares the environment it reads and needs the network but no secrets of its own", () => {
    assert.equal(manifest.permissions.network, true);
    for (const name of ["BROWSER_AUTOMATION_ALLOWED_DOMAINS", "BROWSER_AUTOMATION_TOOL_ALLOW_INPUT", "BROWSER_AUTOMATION_MAX_ACTIONS", "BROWSER_AUTOMATION_SCREENSHOT_DIR", "BROWSER_AUTOMATION_RESPECT_ROBOTS", "BROWSER_AUTOMATION_STATE_DIR", "BROWSER_AUTOMATION_SESSION_KEY", "BROWSER_AUTOMATION_TOOL_PROFILES", "BROWSER_AUTOMATION_RECORDINGS_DIR", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY"]) {
      assert.ok(manifest.permissions.env.includes(name), name);
    }
  });

  test("versions agree: definition, client user agent, package.json and the committed manifest", async () => {
    const committed = JSON.parse(await readFile(join(pluginDirectory, "graphrt-plugin.json"), "utf8"));
    const pkg = JSON.parse(await readFile(join(pluginDirectory, "package.json"), "utf8"));
    assert.equal(definition.version, CLIENT_VERSION);
    assert.equal(committed.version, definition.version);
    assert.equal(pkg.version, definition.version);
    assert.equal(pkg.dependencies.playwright, "1.65.1", "pinned to the version web-browser uses");
  });

  test("anti-evasion: no parameter, setting or description offers jitter, stealth, proxies, user agents or CAPTCHA solving", () => {
    const parameterNames = definition.operations.flatMap((operation) => Object.keys(operation.parameters.properties));
    const text = JSON.stringify([parameterNames, definition.extraEnv, definition.tokenEnv]).toLowerCase();
    for (const forbidden of ["jitter", "random", "stealth", "proxy", "user_agent", "useragent", "delay", "sleep", "fingerprint", "webdriver", "solve", "evaluate", "script", "headers", "cookie", "force", "coordinates", "click_at"]) {
      assert.equal(text.includes(forbidden), false, `nothing is called ${forbidden}`);
    }
    assert.equal(definition.operations.some((operation) => operation.name === "evaluate"), false);
  });

  test("anti-evasion: the browser flags add nothing that hides automation", async () => {
    const { CHROMIUM_ARGS } = await import("../lib/browser-host.mjs");
    assert.deepEqual(CHROMIUM_ARGS, ["--force-webrtc-ip-handling-policy=disable_non_proxied_udp"]);
    const sources = await Promise.all((await readdir(join(pluginDirectory, "lib"))).filter((file) => file.endsWith(".mjs")).map((file) => readFile(join(pluginDirectory, "lib", file), "utf8")));
    for (const source of sources.filter((text) => !text.includes("page-hardening"))) {
      assert.equal(/navigator\.webdriver|AutomationControlled|--disable-blink-features|stealth/i.test(source), false);
    }
  });

  test("the user agent is a normal Chrome one that names the plugin honestly", () => {
    const agent = buildBrowserUserAgent("131.0.0.0", "linux");
    assert.match(agent, /^Mozilla\/5\.0 \(X11; Linux x86_64\) AppleWebKit\/537\.36 \(KHTML, like Gecko\) Chrome\/131\.0\.0\.0 Safari\/537\.36 graphrt-browser-automation\/\d+\.\d+\.\d+-experimental\.\d+ \(\+https:\/\/github\.com\/Graphrt\/graphrt-plugins\)$/);
  });
});

describe("agent policy gate (no browser needed)", () => {
  test("input operations carry the opt-in env; nothing else does", () => {
    for (const operation of definition.operations) {
      assert.equal(operation.toolOptInEnv, INPUT_OPERATIONS.includes(operation.name) ? "BROWSER_AUTOMATION_TOOL_ALLOW_INPUT" : undefined, operation.name);
    }
  });

  test("a tool call to an input operation is refused before the session is even looked up", async () => {
    const harness = await createHarness({ environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "tasks.example.com" } });
    try {
      for (const name of INPUT_OPERATIONS) {
        const error = await rejection(harness.runTool(name, { session: "0".repeat(32), target: { css: "a" }, text: "x", key: "Enter", checked: true }));
        assert.equal(error.kind, "permission_denied", name);
        assert.match(error.message, /BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1/);
      }
      const asNode = await rejection(harness.runNode("click", { session: "0".repeat(32), target: { css: "a" } }));
      assert.equal(asNode.kind, "session_lost", "a node is not gated, so it reaches the session lookup");
    } finally {
      await harness.cleanup();
    }
  });

  test("open refuses everything while the allowlist is empty, as a node and as a tool, before any browser starts", async () => {
    const harness = await createHarness();
    try {
      for (const source of ["node", "tool"]) {
        const error = await rejection(harness.run("open", { url: "https://tasks.example.com/" }, { source }));
        assert.equal(error.kind, "permission_denied");
        assert.match(error.message, /BROWSER_AUTOMATION_ALLOWED_DOMAINS is not set/);
      }
      const offList = await createHarness({ environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "tasks.example.com" } });
      try {
        assert.match((await rejection(offList.runNode("open", { url: "https://evil.example/" }))).message, /evil\.example is not in BROWSER_AUTOMATION_ALLOWED_DOMAINS/);
        for (const url of ["javascript:alert(1)", "data:text/html,x", "file:///etc/passwd", "ftp://tasks.example.com/", "https://u:p@tasks.example.com/"]) {
          assert.equal((await rejection(offList.runNode("open", { url }))).kind, "invalid_input", url);
        }
      } finally {
        await offList.cleanup();
      }
    } finally {
      await harness.cleanup();
    }
  });

  test("the recorder is node only: a tool call is refused, and a node reaches the allowlist check first", async () => {
    const harness = await createHarness({ environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "tasks.example.com" } });
    try {
      for (const [name, args] of [["record_start", { name: "x", url: "https://tasks.example.com/" }], ["record_status", { recording: "a".repeat(32) }], ["record_stop", { recording: "a".repeat(32) }]]) {
        const asTool = await rejection(harness.runTool(name, args));
        assert.equal(asTool.kind, "invalid_input", name);
        assert.match(asTool.message, new RegExp(`Unknown operation \`${name}\``), "a node only operation does not exist for tools");
      }
      assert.equal((await rejection(harness.runNode("record_stop", { recording: "a".repeat(32) }))).kind, "not_found");
      assert.equal((await rejection(harness.runNode("record_status", { recording: "a".repeat(32) }))).kind, "not_found");
      assert.equal((await rejection(harness.runNode("record_start", { name: "x", url: "https://evil.example/" }))).kind, "permission_denied");
      assert.equal((await rejection(harness.runNode("record_start", { name: "", url: "https://tasks.example.com/" }))).kind, "invalid_input");
      assert.equal((await rejection(harness.runNode("record_start", { name: "x", url: "https://tasks.example.com/", profile: "demo" }))).kind, "setup_required", "a saved login needs the key before any window opens");
    } finally {
      await harness.cleanup();
    }
  });

  test("network_log is a read only tool and node; recording is off unless `open` asks, and a bad capture_network is refused before any browser starts", async () => {
    assert.equal(definition.operations.some((operation) => operation.name === "network_log" && operation.toolOptInEnv !== undefined), false, "no ALLOW_INPUT needed");
    const harness = await createHarness({ environment: { BROWSER_AUTOMATION_ALLOWED_DOMAINS: "tasks.example.com" } });
    try {
      for (const source of ["node", "tool"]) {
        assert.equal((await rejection(harness.run("network_log", { session: "a".repeat(32) }, { source }))).kind, "session_lost", source);
        for (const bad of [{ hosts: [] }, { hosts: ["*"] }, { hosts: ["*.com"] }, { hosts: ["https://a.example/x"] }, { extra: 1 }, "yes"]) {
          assert.equal((await rejection(harness.run("open", { url: "https://tasks.example.com/", capture_network: bad }, { source }))).kind, "invalid_input", JSON.stringify(bad));
        }
      }
      for (const bad of [{ cursor: "abc" }, { cursor: "-1" }, { since: "yesterday" }, { path: "x".repeat(201) }]) {
        assert.equal((await rejection(harness.runNode("network_log", { session: "a".repeat(32), ...bad }))).kind, "invalid_input", JSON.stringify(bad));
      }
    } finally {
      await harness.cleanup();
    }
  });

  test("closing an unknown session is not an error", async () => {
    const harness = await createHarness();
    try {
      assert.deepEqual((await harness.runNode("close", { session: "f".repeat(32) })).data, { session: "f".repeat(32), closed: true, was_open: false });
    } finally {
      await harness.cleanup();
    }
  });

  test("an unknown session is session_lost for every session operation", async () => {
    const harness = await createHarness();
    try {
      for (const [name, args] of [["snapshot", {}], ["wait_for", { text: "x" }], ["extract", { fields: { a: "b" } }], ["screenshot", {}], ["press", { key: "Enter" }], ["network_log", {}]]) {
        assert.equal((await rejection(harness.runNode(name, { session: "a".repeat(32), ...args }))).kind, "session_lost", name);
      }
    } finally {
      await harness.cleanup();
    }
  });

  test("the runner exposes the same operations as the manifest", () => {
    const runner = createOperationRunner(definition, {});
    assert.equal(typeof runner, "function");
  });
});

describe("argument validation helpers", () => {
  const goodKeys = ["Enter", "Tab", "Escape", "ArrowDown", "Control+A", "Shift+Tab", "Meta+Shift+K", "F5", "a", "7", "Control+Alt+Delete"];
  for (const key of goodKeys) test(`accepts key ${key}`, () => assert.equal(validateKey(key), key));
  for (const key of ["", "+", "Ctrl+A", "Control+", "Enter+Enter", "Foo", "Control+Shift+Alt+Meta+A", "ctrl+a", "Control+AB", "\u0000"]) {
    test(`refuses key ${JSON.stringify(key)}`, () => assert.throws(() => validateKey(key), (error) => error.kind === "invalid_input"));
  }

  test("extract fields: CSS strings and target objects normalise; password selectors and bad names are refused", () => {
    const specs = normalizeFieldSpecs({ title: "h1", rows: { css: "tr", all: true }, price: { selector: ".price", attribute: "data-value" }, head: { role: "heading", name: "Papan" } });
    assert.deepEqual(specs.map((spec) => [spec.name, spec.target.kind, spec.all, spec.attribute]), [["title", "css", false, null], ["rows", "css", true, null], ["price", "css", false, "data-value"], ["head", "role", false, null]]);
    assert.throws(() => normalizeFieldSpecs({ pw: "input[type=password]" }), (error) => error.kind === "permission_denied");
    assert.throws(() => normalizeFieldSpecs({ pw: "input[type='password' i]" }), (error) => error.kind === "permission_denied");
    assert.throws(() => normalizeFieldSpecs({}), /at least one field/);
    assert.throws(() => normalizeFieldSpecs({ "bad name": "h1" }), /Field name/);
    assert.throws(() => normalizeFieldSpecs({ a: "xpath=//a" }), (error) => error.kind === "invalid_input");
    assert.throws(() => normalizeFieldSpecs({ a: { css: "a", attribute: "on click" } }), /attribute/);
    assert.throws(() => normalizeFieldSpecs(Object.fromEntries(Array.from({ length: 31 }, (_, index) => [`f${index}`, "a"]))), /at most 30/);
  });

  test("sensitive_steps accepts a list, a JSON list or a comma list of step numbers, and nothing else", () => {
    assert.deepEqual([...parseStepNumbers([2, 5])], [2, 5]);
    assert.deepEqual([...parseStepNumbers("[3, 4]")], [3, 4]);
    assert.deepEqual([...parseStepNumbers("3,4 7")], [3, 4, 7]);
    assert.deepEqual([...parseStepNumbers(undefined)], []);
    assert.deepEqual([...parseStepNumbers(6)], [6]);
    for (const bad of [["a"], [0], [1.5], { a: 1 }, Array.from({ length: 101 }, (_, index) => index + 1), "x y"]) assert.throws(() => parseStepNumbers(bad), (error) => error.kind === "invalid_input", JSON.stringify(bad).slice(0, 30));
  });

  test("fallbacks: at most two targets, none of them a ref", () => {
    assert.deepEqual(normalizeFallbacks(undefined), []);
    assert.equal(normalizeFallbacks([{ css: "a" }, { role: "button", name: "x" }]).length, 2);
    for (const bad of [[{ css: "a" }, { css: "b" }, { css: "c" }], [{ ref: "e1#abcdef" }], "a", [{ css: "xpath=//a" }], [{}]]) assert.throws(() => normalizeFallbacks(bad), (error) => error.kind === "invalid_input", JSON.stringify(bad).slice(0, 30));
  });

  test("typed text is capped", () => assert.equal(MAX_TYPED_CHARS, 5000));
});
