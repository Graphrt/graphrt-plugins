/**
 * browser-automation under graphrt's plugin sandbox (`--plugin-sandbox enforce`), with a REAL graphrt, a REAL Chromium
 * and the local fixture site. Skipped unless both are given:
 *   BROWSER_AUTOMATION_E2E=1 BROWSER_AUTOMATION_SANDBOX_GRAPHRT=/path/to/graphrt node --test test/sandbox.test.mjs
 * (graphrt 0.18.0 or newer, Linux; Chromium installed as `npx playwright install chromium`). A kernel with Landlock older than 9
 * cannot confine `permissions.display` exactly, so graphrt runs here with `--plugin-sandbox-level guard`, as its error says.
 *
 * What it proves, with the manifest AS SHIPPED (only the entry file of a COPY differs, to allow 127.0.0.1 as a "public" host):
 *  - a real workflow (open, wait, click, type, screenshot, close) runs confined, and the screenshot lands in the one folder that was granted;
 *  - without the grant of the browsers folder the plugin cannot start Chromium (nothing but the granted folder may start programs);
 *  - a folder that was not granted cannot be written (the sandbox, not the plugin, says no);
 *  - the plugin never sees what it was not given: a variable that is not in its `env` list never reaches it;
 *  - a visible window (`headed`) opens under the sandbox, on a fresh home folder (needs DISPLAY: `xvfb-run -a ...`);
 *  - headless sessions never connect to the screen (they run with a DISPLAY that leads nowhere);
 *  - the deny paths, from inside the confined process (a probe entry file): another process's /proc/<pid>/environ, /sys outside
 *    /sys/devices and /sys/bus, a program outside the Chromium folders, and a program the plugin itself wrote into a folder it may write;
 *  - a browsers folder that is the home folder or overlaps a folder the plugin writes is refused before anything starts.
 *
 * The copy runs the plugin's own code through a two-line entry file that allows 127.0.0.1 as a "public" host (the real
 * entry cannot: that switch exists only in tests). Nothing leaves the machine and no model is called.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { startFixtureSite } from "./fixtures/site.mjs";

const graphrt = process.env.BROWSER_AUTOMATION_SANDBOX_GRAPHRT;
const skip = process.env.BROWSER_AUTOMATION_E2E !== "1" ? "set BROWSER_AUTOMATION_E2E=1 to run" : !graphrt ? "set BROWSER_AUTOMATION_SANDBOX_GRAPHRT to a graphrt 0.18.0 or newer" : process.platform !== "linux" ? "the sandbox exists on Linux only" : !hasLandlock() ? "this kernel has no Landlock, so graphrt cannot confine a plugin here" : false;
function hasLandlock() {
  try {
    return readFileSync("/sys/kernel/security/lsm", "utf8").split(",").includes("landlock");
  } catch {
    return false;
  }
}
const pluginDirectory = fileURLToPath(new URL("..", import.meta.url));
const PROBE_ENTRY = `import { startPlugin } from "./lib/shared/operations.mjs";
import { execFile } from "node:child_process";
import { chmod, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
const run = (program) => new Promise((resolve) => execFile(program, ["--version"], (error) => resolve(error ? { ok: false, code: error.code ?? String(error.message).slice(0, 80) } : { ok: true })));
const probe = {
  name: "probe",
  title: "Probe",
  description: "Tries one thing the sandbox must refuse or allow, and says what happened",
  parameters: { type: "object", properties: { action: { type: "string", description: "What to try" }, path: { type: "string", description: "Where" } }, required: ["action", "path"] },
  run: async ({ args }) => {
    try {
      if (args.action === "read") return { data: { ok: true, bytes: (await readFile(args.path)).length } };
      if (args.action === "environments") {
        // Every /proc/<pid>/environ this process can read: does one hold the sentinel of graphrt's own environment? Plus a control: its own.
        const { readdir } = await import("node:fs/promises");
        let readable = 0;
        let holdsSentinel = false;
        for (const entry of await readdir("/proc")) {
          if (!/^\\d+$/.test(entry) || entry === String(process.pid)) continue;
          try {
            const text = (await readFile("/proc/" + entry + "/environ")).toString("latin1");
            readable += 1;
            if (text.includes(args.path)) holdsSentinel = true;
          } catch {}
        }
        const own = (await readFile("/proc/self/environ")).toString("latin1");
        return { data: { ok: !holdsSentinel, code: "readable=" + readable + ",own=" + own.length + ",sees_own_pid=" + (own.length > 0) } };
      }
      if (args.action === "exec") return { data: await run(args.path) };
      if (args.action === "write-and-exec") {
        const file = join(args.path, "own-program.sh");
        await writeFile(file, "#!/bin/sh\\nexit 0\\n");
        await chmod(file, 0o755);
        return { data: await run(file) };
      }
      return { data: { ok: false, code: "unknown_action" } };
    } catch (error) {
      return { data: { ok: false, code: error.code ?? "error" } };
    }
  },
};
await startPlugin({ name: "browser-automation", version: "0.0.0", description: "probe", tokenEnv: "BROWSER_AUTOMATION_ALLOWED_DOMAINS", resolveAccessToken: () => "local", createClient: () => ({}), operations: [probe] });
`;
const headedSkip = process.env.DISPLAY ? false : "no display: run under xvfb-run -a";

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
  let browsersRoot;
  let probe;

  before(async () => {
    site = await startFixtureSite({ host: "127.0.0.1" });
    scratch = await mkdtemp(join(tmpdir(), "ba-sandbox-"));
    homeDirectory = join(scratch, "home");
    granted = { screenshots: join(scratch, "granted-shots"), profiles: join(scratch, "granted-profiles"), recordings: join(scratch, "granted-recordings") };
    await Promise.all([homeDirectory, ...Object.values(granted)].map((directory) => mkdir(directory, { recursive: true })));
    confined = join(scratch, "confined");
    await prepareConfinedCopy(confined);
    probe = join(scratch, "probe");
    await prepareProbeCopy(probe);
    browsersRoot = await browsersFolder();
  });
  after(async () => {
    await site?.close();
    await rm(scratch, { recursive: true, force: true });
  });

  // Asynchronous on purpose: the fixture site lives in this process, which must keep answering while graphrt runs.
  async function runGraphrt(directory, workflow, extraEnvironment = {}) {
    const file = join(scratch, `workflow-${Math.random().toString(16).slice(2)}.yaml`);
    await writeFile(file, workflow);
    const child = spawn(graphrt, ["run", file, "--plugins", directory, "--no-default-plugins", "--plugin-sandbox", "enforce", "--plugin-sandbox-level", "guard", "--timeout-ms", "90000"], {
      cwd: scratch,
      env: {
        PATH: process.env.PATH,
        HOME: homeDirectory,
        // graphrt passes these on to the plugin only when it has a display (the headed test); the others never matter to it.
        ...(process.env.DISPLAY ? { DISPLAY: process.env.DISPLAY } : {}),
        ...(process.env.XAUTHORITY ? { XAUTHORITY: process.env.XAUTHORITY } : {}),
        GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR: browsersRoot,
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

  test("the shipped manifest declares what the plugin needs, so `enforce` accepts it", async () => {
    const manifest = JSON.parse(await readFile(join(pluginDirectory, "graphrt-plugin.json"), "utf8"));
    assert.equal(manifest.permissions.display, true);
    assert.deepEqual(manifest.permissions.exec, ["${GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR}/chromium*-*"]);
    assert.ok(manifest.permissions.env.includes("GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR"));
    assert.ok(manifest.min_graphrt_version.split(".").map(Number)[1] >= 18, "display and exec patterns need graphrt 0.18.0");
  });

  test("without the grant of the browsers folder Chromium cannot start", async () => {
    // The variable is set to a folder with no browser in it: nothing may be started from anywhere else.
    const empty = join(scratch, "no-browsers");
    await mkdir(empty);
    const result = await runGraphrt(confined, workflowFor(`    - { id: open, type: browser-automation.open, url: "${site.origin}/board" }`), { GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR: empty });
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}${result.stderr}`, /chromium|browser/i);
    assert.equal(site.state.hits.length, 0, "no browser started, so the site was not asked");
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

  test("goto, scroll and drag run confined: another page, an element into view, the page by direction, a drag by an offset", async () => {
    const session = "{{#open.data.session#}}";
    const steps = `    - { id: open, type: browser-automation.open, url: "${site.origin}/lab" }
    - { id: first, type: browser-automation.wait_for, session: "${session}", text: "Lab", timeout_seconds: 10 }
    - { id: next, type: browser-automation.goto, session: "${session}", url: "${site.origin}/lab/dua" }
    - { id: back, type: browser-automation.goto, session: "${session}", url: "${site.origin}/lab" }
    - { id: into, type: browser-automation.scroll, session: "${session}", target: { label: "Banner carousel" } }
    - { id: down, type: browser-automation.scroll, session: "${session}", direction: bottom }
    - { id: top, type: browser-automation.scroll, session: "${session}", direction: top }
    - { id: swipe, type: browser-automation.drag, session: "${session}", target: { label: "Banner carousel" }, offset: { x: -200, y: 0 } }
    - { id: close, type: browser-automation.close, session: "${session}" }`;
    const edges = ["open>first", "first>next", "next>back", "back>into", "into>down", "down>top", "top>swipe", "swipe>close"].map((edge) => `    - { source: ${edge.split(">")[0]}, target: ${edge.split(">")[1]} }`).join("\n");
    const result = await runGraphrt(confined, `${workflowFor(steps)}${edges}\n`);
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.ok(site.state.hits.some((hit) => String(hit.url ?? hit).includes("/lab/dua")), "goto reached the second page");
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

  test("headless sessions never connect to the screen: they run with a DISPLAY that leads nowhere", async () => {
    const steps = `    - { id: open, type: browser-automation.open, url: "${site.origin}/board" }
    - { id: wait, type: browser-automation.wait_for, session: "{{#open.data.session#}}", text: "Review kontrak", timeout_seconds: 10 }
    - { id: close, type: browser-automation.close, session: "{{#open.data.session#}}" }`;
    const edges = ["open>wait", "wait>close"].map((edge) => `    - { source: ${edge.split(">")[0]}, target: ${edge.split(">")[1]} }`).join("\n");
    const result = await runGraphrt(confined, `${workflowFor(steps)}${edges}\n`, { DISPLAY: ":987", XAUTHORITY: join(scratch, "no-such-authority") });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
  });

  describe("what the confined process cannot do (a probe with the shipped permissions)", () => {
    async function tryIt(action, path, extraEnvironment = {}) {
      const steps = `    - { id: probe, type: browser-automation.probe, action: ${JSON.stringify(action)}, path: ${JSON.stringify(path)} }
    - { id: answer, type: answer, answer: "PROBE {{#probe.data.ok#}} {{#probe.data.code#}}" }`;
      const edges = `    - { source: probe, target: answer }\n`;
      const result = await runGraphrt(probe, `${workflowFor(steps).replace("target: open", "target: probe")}${edges}`, extraEnvironment);
      const output = `${result.stdout}${result.stderr}`;
      const match = /PROBE (true|false) ?(\S*)/.exec(output);
      assert.ok(match, `the probe did not answer: ${output.slice(-600)}`);
      return { ok: match[1] === "true", code: match[2] };
    }

    test("it can read what it was given: the CPU topology under /sys/devices", async () => {
      assert.equal((await tryIt("read", "/sys/devices/system/cpu/possible")).ok, true);
    });
    // With bubblewrap graphrt gives the plugin a /proc of its own; without it, a /proc that names only the plugin's processes. Both are run.
    const modes = [["with bubblewrap when this machine has it", {}], ["without bubblewrap (not on the PATH)", () => ({ PATH: join(scratch, "bin-without-bwrap") })]];
    for (const [label, extra] of modes) {
      test(`no other process's /proc/<pid>/environ it can open holds the environment of graphrt, ${label}`, async () => {
        // `ok` is true when NO readable environ holds the sentinel. The control is the probe's own /proc/self/environ, which must be readable:
        // a /proc that is merely missing (ENOENT) proves nothing, a readable one that lacks the sentinel does.
        if (typeof extra === "function") {
          const bin = join(scratch, "bin-without-bwrap");
          await mkdir(bin, { recursive: true });
          await symlink(process.execPath, join(bin, "node")).catch(() => {});
        }
        const outcome = await tryIt("environments", "SECRET-SENTINEL-6021", typeof extra === "function" ? extra() : extra);
        assert.equal(outcome.ok, true, `a process environment with the sentinel was readable (${outcome.code})`);
        assert.match(outcome.code, /own=[1-9]\d*/, "the control: the probe reads its own /proc/self/environ");
      });
    }
    test("the environment of this test's process, by pid, cannot be opened", async () => {
      const outcome = await tryIt("read", `/proc/${process.pid}/environ`);
      assert.equal(outcome.ok, false, "opened");
      assert.match(outcome.code, /EACCES|EPERM|ENOENT/);
      // ENOENT means the pid is not in the plugin's own /proc (bubblewrap): fine here, because the test above is the proof that no environment leaks.
    });
    test("it cannot read /sys outside /sys/devices and /sys/bus", async () => {
      for (const path of ["/sys/kernel/security/lsm", "/sys/kernel/mm/transparent_hugepage/enabled", "/sys/fs/cgroup/cgroup.controllers"]) {
        const outcome = await tryIt("read", path);
        assert.equal(outcome.ok, false, path);
        assert.match(outcome.code, /EACCES|ENOENT|EPERM/, path);
      }
    });
    test("it cannot start a program outside the Chromium folders", async () => {
      const outcome = await tryIt("exec", "/bin/true");
      assert.equal(outcome.ok, false);
      assert.match(outcome.code, /EACCES|EPERM/);
    });
    test("it cannot start a program it wrote into a folder it may write", async () => {
      const outcome = await tryIt("write-and-exec", granted.profiles);
      assert.equal(outcome.ok, false);
      assert.match(outcome.code, /EACCES|EPERM/);
    });
  });

  describe("a browsers folder the plugin could also write is refused before anything starts", () => {
    const open = (site) => `    - { id: open, type: browser-automation.open, url: "${site.origin}/board" }`;
    test("the home folder", async () => {
      const before = site.state.hits.length;
      const result = await runGraphrt(confined, workflowFor(open(site)), { GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR: homeDirectory });
      assert.notEqual(result.status, 0);
      assert.match(`${result.stdout}${result.stderr}`, /home|refus|grant|BROWSERS_DIR/i);
      assert.equal(site.state.hits.length, before);
    });
    test("the state folder, a folder inside it, and a folder above all the writable ones", async () => {
      for (const folder of [granted.profiles, join(granted.profiles, "chromium-1"), scratch]) {
        const before = site.state.hits.length;
        const result = await runGraphrt(confined, workflowFor(open(site)), { GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR: folder });
        assert.notEqual(result.status, 0, folder);
        assert.match(`${result.stdout}${result.stderr}`, /overlaps|BROWSERS_DIR/, folder);
        assert.equal(site.state.hits.length, before, folder);
      }
    });
  });

  test("a visible window opens under the sandbox on a fresh home folder, and its files stay in the granted state folder", { skip: headedSkip }, async () => {
    const fresh = await mkdtemp(join(scratch, "fresh-home-"));
    const steps = `    - { id: open, type: browser-automation.open, url: "${site.origin}/board", headed: true }
    - { id: wait, type: browser-automation.wait_for, session: "{{#open.data.session#}}", text: "Review kontrak", timeout_seconds: 10 }
    - { id: close, type: browser-automation.close, session: "{{#open.data.session#}}" }`;
    const edges = ["open>wait", "wait>close"].map((edge) => `    - { source: ${edge.split(">")[0]}, target: ${edge.split(">")[1]} }`).join("\n");
    const result = await runGraphrt(confined, `${workflowFor(steps)}${edges}\n`, { HOME: fresh });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    assert.deepEqual(await readdir(fresh), [], "the window wrote nothing under the user's home");
    assert.ok((await readdir(granted.profiles)).includes("chromium-home"), "its own home is inside the granted state folder");
  });
});

// The confined copy with a probe in place of the plugin's code: same manifest permissions, one node that tries one thing.
async function prepareProbeCopy(destination) {
  await prepareConfinedCopy(destination);
  const manifestPath = join(destination, "graphrt-plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const node = { kind: "browser-automation.probe", title: "Probe", description: "Tries one thing the sandbox must refuse", category: "integration", config_schema: { type: "object", properties: { action: { type: "string" }, path: { type: "string" } }, required: ["action", "path"] }, outputs: [{ name: "data", type: "any", description: "What happened" }, { name: "next_cursor", type: "string", description: "none" }] };
  await writeFile(manifestPath, JSON.stringify({ ...manifest, args: ["probe-entry.mjs"], nodes: [node], tools: [] }, null, 2));
  await writeFile(join(destination, "probe-entry.mjs"), PROBE_ENTRY);
}

// The plugin folder without tests and the test entry file. The manifest stays exactly as shipped, with its permissions.
async function prepareConfinedCopy(destination) {
  await cp(pluginDirectory, destination, { recursive: true, filter: (source) => !/[\\/]test([\\/]|$)/.test(source.slice(pluginDirectory.length)) && !/[\\/]\.local-browsers([\\/]|$)/.test(source) });
  const manifestPath = join(destination, "graphrt-plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  await writeFile(manifestPath, JSON.stringify({ ...manifest, args: ["plugin-test-entry.mjs"] }, null, 2));
  await writeFile(join(destination, "plugin-test-entry.mjs"), ENTRY);
}

// The folder the Playwright install keeps its browsers in: what a person grants as GRAPHRT_PLUGIN_BROWSER_AUTOMATION__BROWSERS_DIR.
async function browsersFolder() {
  const { chromium } = await import("playwright");
  const root = dirname(dirname(dirname(chromium.executablePath())));
  if (!existsSync(root) || !(await readdir(root)).some((name) => name.startsWith("chromium"))) throw new Error(`no Chromium in ${root}: run \`npx playwright install chromium\``);
  return root;
}
