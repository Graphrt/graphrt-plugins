/**
 * browser-automation under graphrt's plugin sandbox (`--plugin-sandbox enforce`), with a REAL graphrt, a REAL Chromium
 * and the local fixture site. Skipped unless both are given:
 *   BROWSER_AUTOMATION_E2E=1 BROWSER_AUTOMATION_SANDBOX_GRAPHRT=/path/to/graphrt node --test test/sandbox.test.mjs
 * (graphrt 0.13 or newer, Linux; Chromium installed as `npx playwright install chromium` in this folder or the cache).
 *
 * What it proves:
 *  - the manifest as shipped declares no sandbox, so `enforce` refuses the plugin with a message that says what is missing;
 *  - with the declarations of sandbox-profile.json added to a COPY of the manifest, a real workflow (open, wait, click,
 *    type, screenshot, close) runs confined, and the screenshot lands in the one folder that was granted;
 *  - a folder that was not granted cannot be written (the sandbox, not the plugin, says no);
 *  - the plugin never sees what it was not given: a variable that is not in its `env` list never reaches it.
 *
 * The copy runs the plugin's own code through a two-line entry file that allows 127.0.0.1 as a "public" host (the real
 * entry cannot: that switch exists only in tests). Nothing leaves the machine and no model is called.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFixtureSite } from "./fixtures/site.mjs";

const graphrt = process.env.BROWSER_AUTOMATION_SANDBOX_GRAPHRT;
const skip = process.env.BROWSER_AUTOMATION_E2E !== "1" ? "set BROWSER_AUTOMATION_E2E=1 to run" : !graphrt ? "set BROWSER_AUTOMATION_SANDBOX_GRAPHRT to a graphrt 0.13 or newer" : process.platform !== "linux" ? "the sandbox exists on Linux only" : !hasLandlock() ? "this kernel has no Landlock, so graphrt cannot confine a plugin here" : false;
function hasLandlock() {
  try {
    return readFileSync("/sys/kernel/security/lsm", "utf8").split(",").includes("landlock");
  } catch {
    return false;
  }
}
const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));

const ENTRY = `import { startPlugin } from "./lib/shared/operations.mjs";
import { installShutdownHandlers } from "./lib/shutdown.mjs";
import { createPluginDefinition } from "./definition.mjs";
const pluginDefinition = createPluginDefinition({ allowedTestHosts: ["127.0.0.1"] });
const shutdown = installShutdownHandlers({ closeAllClients: pluginDefinition.closeAllClients, waitForRunningOperations: pluginDefinition.waitForRunningOperations });
await startPlugin(pluginDefinition);
await shutdown("host closed the connection", { letRunningFinish: true });
`;

describe("browser-automation under the plugin sandbox (real graphrt, real Chromium)", { skip }, () => {
  let site;
  let scratch;
  let confined;
  let homeDirectory;
  let granted;

  before(async () => {
    site = await startFixtureSite({ host: "127.0.0.1" });
    scratch = await mkdtemp(join(tmpdir(), "ba-sandbox-"));
    homeDirectory = join(scratch, "home");
    granted = { screenshots: join(scratch, "granted-shots"), profiles: join(scratch, "granted-profiles"), recordings: join(scratch, "granted-recordings") };
    await Promise.all([homeDirectory, ...Object.values(granted)].map((directory) => mkdir(directory, { recursive: true })));
    confined = join(scratch, "confined");
    await prepareConfinedCopy(confined);
  });
  after(async () => {
    await site?.close();
    await rm(scratch, { recursive: true, force: true });
  });

  // Asynchronous on purpose: the fixture site lives in this process, which must keep answering while graphrt runs.
  async function runGraphrt(directory, workflow, extraEnvironment = {}) {
    const file = join(scratch, `workflow-${Math.random().toString(16).slice(2)}.yaml`);
    await writeFile(file, workflow);
    const child = spawn(graphrt, ["run", file, "--plugins", directory, "--no-default-plugins", "--plugin-sandbox", "enforce", "--timeout-ms", "90000"], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH,
        HOME: homeDirectory,
        BROWSER_AUTOMATION_ALLOWED_DOMAINS: "127.0.0.1",
        BROWSER_AUTOMATION_RESPECT_ROBOTS: "0",
        BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100",
        GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR: granted.screenshots,
        GRAPHRT_PLUGIN_BROWSER_AUTOMATION__STATE_DIR: granted.profiles,
        GRAPHRT_PLUGIN_BROWSER_AUTOMATION__RECORDINGS_DIR: granted.recordings,
        // Not in the plugin's `env` list: it must never arrive.
        SANDBOX_TEST_SECRET: "SECRET-SENTINEL-6021",
        ...extraEnvironment,
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), 120000);
    const status = await new Promise((resolve) => child.on("close", resolve));
    clearTimeout(timer);
    return { status, stdout, stderr };
  }

  const workflowFor = (steps) => `version: "1"
name: sandbox-check
graph:
  nodes:
    - { id: start, type: start }
${steps}
  edges:
    - { source: start, target: open }
`;

  test("the manifest as shipped declares nothing, so `enforce` refuses it and says so", async () => {
    const result = await runGraphrt(pluginDirectory, workflowFor(`    - { id: open, type: browser-automation.open, url: "${site.origin}/board" }`));
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /sandbox|declare|permissions/i, "the refusal talks about the sandbox declarations");
    assert.equal(site.state.hits.length, 0, "the plugin never started, so the site was not asked");
  });

  test("a workflow runs confined: open, wait, type, click, screenshot and close, with the screenshot in the granted folder", async () => {
    const steps = `    - { id: open, type: browser-automation.open, url: "${site.origin}/board" }
    - { id: wait, type: browser-automation.wait_for, session: "{{#open.data.session#}}", text: "Review kontrak", timeout_seconds: 10 }
    - { id: search, type: browser-automation.type, session: "{{#open.data.session#}}", target: { label: "Cari tugas" }, text: "Laporan", submit: true }
    - { id: done, type: browser-automation.click, session: "{{#open.data.session#}}", target: { role: button, name: "Selesai", exact: true, within: { role: row, has_text: "Laporan Q4" } } }
    - { id: shot, type: browser-automation.screenshot, session: "{{#open.data.session#}}" }
    - { id: close, type: browser-automation.close, session: "{{#open.data.session#}}" }
    - { id: answer, type: answer, answer: "ok {{#done.data.title#}}" }`;
    const extraEdges = ["open>wait", "wait>search", "search>done", "done>shot", "shot>close", "close>answer"].map((edge) => `    - { source: ${edge.split(">")[0]}, target: ${edge.split(">")[1]} }`).join("\n");
    const result = await runGraphrt(confined, `${workflowFor(steps)}${extraEdges}\n`);
    const output = `${result.stdout}${result.stderr}`;
    assert.equal(result.status, 0, output);
    assert.deepEqual(site.state.completed, ["1042"], "the click did its work through the confined plugin");
    const shots = await readdir(granted.screenshots);
    assert.equal(shots.length, 1, "the screenshot went to the folder that was granted");
    assert.equal(output.includes("SECRET-SENTINEL-6021"), false);
  });

  test("a folder that was not granted cannot be written: the sandbox says no, and nothing is written there", async () => {
    const elsewhere = join(scratch, "not-granted");
    await mkdir(elsewhere);
    const steps = `    - { id: open, type: browser-automation.open, url: "${site.origin}/board" }
    - { id: wait, type: browser-automation.wait_for, session: "{{#open.data.session#}}", text: "Review kontrak", timeout_seconds: 10 }
    - { id: shot, type: browser-automation.screenshot, session: "{{#open.data.session#}}" }
    - { id: close, type: browser-automation.close, session: "{{#open.data.session#}}" }`;
    const edges = ["open>wait", "wait>shot", "shot>close"].map((edge) => `    - { source: ${edge.split(">")[0]}, target: ${edge.split(">")[1]} }`).join("\n");
    // The plugin's own folder variable points outside the grant; the grant variable is not used when the own one is set.
    const result = await runGraphrt(confined, `${workflowFor(steps)}${edges}\n`, { BROWSER_AUTOMATION_SCREENSHOT_DIR: elsewhere });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /Could not save a screenshot in .*permission denied.*GRAPHRT_PLUGIN_BROWSER_AUTOMATION__SCREENSHOT_DIR/s, "the error says what to grant");
    assert.deepEqual(await readdir(elsewhere), [], "nothing was written outside the grant");
  });
});

// The plugin folder without tests, the sandbox declarations of sandbox-profile.json added to the manifest, the test
// entry file, and a headless Chromium inside the folder (the one place the profile lets the plugin start programs from).
async function prepareConfinedCopy(destination) {
  await cp(pluginDirectory, destination, { recursive: true, filter: (source) => !/[\\/]test([\\/]|$)/.test(source.slice(pluginDirectory.length)) && !/[\\/]\.local-browsers([\\/]|$)/.test(source) });
  const profile = JSON.parse(await readFile(join(pluginDirectory, "sandbox-profile.json"), "utf8"));
  const manifestPath = join(destination, "graphrt-plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const confinedManifest = { ...manifest, min_graphrt_version: profile.min_graphrt_version, args: ["plugin-test-entry.mjs"], permissions: { ...manifest.permissions, ...profile.permissions, exec: profile.permissions.exec.map((entry) => entry.replace("<plugin folder>", destination)) } };
  await writeFile(manifestPath, JSON.stringify(confinedManifest, null, 2));
  await writeFile(join(destination, "plugin-test-entry.mjs"), ENTRY);
  const target = join(destination, "node_modules", "playwright-core", ".local-browsers");
  await mkdir(target, { recursive: true });
  const source = await headlessShellFolder();
  await cp(source, join(target, source.split("/").at(-1)), { recursive: true });
}

// Where the installed headless Chromium lives: the plugin folder's own install, or the Playwright cache.
async function headlessShellFolder() {
  const local = join(pluginDirectory, "node_modules", "playwright-core", ".local-browsers");
  const { chromium } = await import("playwright");
  const revision = /chromium-(\d+)/.exec(chromium.executablePath())?.[1];
  const roots = [local, dirname(dirname(dirname(chromium.executablePath())))];
  for (const root of roots) {
    if (!existsSync(root)) continue;
    const found = (await readdir(root)).find((name) => name === `chromium_headless_shell-${revision}`);
    if (found) return join(root, found);
  }
  throw new Error(`no chromium_headless_shell-${revision} found: run \`npx playwright install chromium\``);
}
