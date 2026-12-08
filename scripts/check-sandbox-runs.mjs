/**
 * Runs every plugin that declares sandbox permissions through a real graphrt with `--plugin-sandbox enforce`, and
 * checks that the process starts confined, loads its code and answers. That is all it proves: the plugin starts under
 * its folders, its programs and its network rules and its first operation reaches the plugin's own code. It does not
 * call each host the plugin can use (that needs credentials): the hosts are checked against the code by
 * scripts/test/plugin-sandbox-hosts.test.mjs, and `--network` makes real calls through the proxy to two public APIs.
 *
 * Each plugin is called with its first operation and a placeholder for every required field. Answering with an error of its own (`invalid_input`,
 * `auth_error`: no credential) counts, because the plugin ran. What does not count is graphrt failing to start it
 * (`plugin_start`), a refusal to load it, or a file, module or permission error from inside the process.
 * `--network` also makes a few real calls to public APIs that need no key, which go through the proxy.
 *
 * Needs a graphrt that knows the permission keys. Until it is released, `--lower-min-version` runs copies of the
 * plugins whose `min_graphrt_version` is the graphrt given (a build from the branch that adds the sandbox).
 *
 * Usage: node scripts/check-sandbox-runs.mjs --graphrt <binary> [--lower-min-version] [--network] [plugin ...]
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./plugins.mjs";

/** Public APIs that need no key: `[plugin, operation, inputs]`. */
const NETWORK_CALLS = [
  ["currency-rates", "get_latest_rates", { base: "USD" }],
  ["open-meteo", "get_forecast", { latitude: -6.2, longitude: 106.8, current: ["temperature_2m"] }],
];
const START_FAILURE = /plugin_start|failed to start|graphrt sandbox:|cannot set up|EACCES|EPERM|ENOENT|ERR_MODULE_NOT_FOUND|Cannot find (module|package)|skipped: invalid plugin manifest/;

const args = process.argv.slice(2);
const flag = (name) => args.includes(name);
const graphrtIndex = args.indexOf("--graphrt");
if (graphrtIndex < 0 || !args[graphrtIndex + 1]) throw new Error("usage: check-sandbox-runs.mjs --graphrt <binary> [--lower-min-version] [--network] [plugin ...]");
const graphrt = args[graphrtIndex + 1];
const only = args.filter((arg, index) => !arg.startsWith("--") && index !== graphrtIndex + 1);

const manifests = readdirSync(REPO_ROOT, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .flatMap((entry) => {
    try {
      return [{ directory: join(REPO_ROOT, entry.name), manifest: JSON.parse(readFileSync(join(REPO_ROOT, entry.name, "graphrt-plugin.json"), "utf8")) }];
    } catch {
      return [];
    }
  })
  .filter(({ manifest }) => manifest.runtime === "process" && ["domains", "fs", "exec"].some((key) => key in (manifest.permissions ?? {})))
  .filter(({ manifest }) => only.length === 0 || only.includes(manifest.name));

const work = mkdtempSync(join(tmpdir(), "sandbox-runs-"));
const home = join(work, "home");
const plugins = join(work, "plugins");
cpSync(REPO_ROOT, plugins, { recursive: true, filter: (source) => !/[\\/](\.git|wasm|docs|web)([\\/]|$)/.test(source.slice(REPO_ROOT.length)) });
if (flag("--lower-min-version")) {
  const version = spawnSync(graphrt, ["--version"], { encoding: "utf8" }).stdout.trim().split(/\s+/).pop();
  for (const { manifest } of manifests) {
    const path = join(plugins, manifest.name, "graphrt-plugin.json");
    const copy = JSON.parse(readFileSync(path, "utf8"));
    copy.min_graphrt_version = version;
    writeFileSync(path, JSON.stringify(copy, null, 2));
  }
}

function run(name, operation, inputs) {
  const result = spawnSync(
    graphrt,
    ["plugin", "run", name, operation, "--plugins", join(plugins, name), "--no-default-plugins", "--plugin-sandbox", "enforce", "--inputs-json", JSON.stringify(inputs)],
    { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home }, timeout: 120_000, cwd: work },
  );
  return { status: result.status, text: `${result.stdout}${result.stderr}` };
}

/** A value of the right type for each required field: enough to get past graphrt's own validation to the plugin. */
function placeholderInputs(node) {
  const schema = node.config_schema ?? {};
  const placeholders = { string: "x", integer: 1, number: 1, boolean: true, array: [], object: {} };
  return Object.fromEntries((schema.required ?? []).map((field) => [field, placeholders[schema.properties?.[field]?.type] ?? "x"]));
}

let failures = 0;
for (const { manifest } of manifests) {
  const node = manifest.nodes[0];
  const operation = node.kind.slice(manifest.name.length + 1);
  const { status, text } = run(manifest.name, operation, placeholderInputs(node));
  const failed = START_FAILURE.test(text) || (status !== 0 && !/operation failed: [a-z_]+:/.test(text));
  if (failed) failures += 1;
  const reached = /operation failed: ([a-z_]+)/.exec(text)?.[1] ?? (status === 0 ? "answered" : "?");
  console.log(`${failed ? "FAIL" : "ok  "} ${manifest.name} ${operation} (${reached})${failed ? `\n${text.split("\n").filter((line) => !line.startsWith("warning:")).slice(0, 8).join("\n")}` : ""}`);
}
if (flag("--network")) {
  for (const [name, operation, inputs] of NETWORK_CALLS) {
    if (only.length > 0 && !only.includes(name)) continue;
    const { status, text } = run(name, operation, inputs);
    const failed = status !== 0 || !/"data"|"result"/.test(text);
    if (failed) failures += 1;
    console.log(`${failed ? "FAIL" : "ok  "} ${name} ${operation} (network)${failed ? `\n${text.slice(0, 600)}` : ""}`);
  }
}
rmSync(work, { recursive: true, force: true });
console.log(`${manifests.length} plugins, ${failures} failed`);
process.exit(failures === 0 ? 0 : 1);
