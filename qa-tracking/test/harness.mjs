/**
 * The world of the end-to-end test: a pretend Notion, Slack, model, shop and analytics, copies of the four plugins that talk to
 * them instead of the real services, and a way to run the workflow with graphrt (and to answer its `human-input` pauses).
 *
 * The plugin copies differ from the shipped plugins in ONE file each, `plugin-test-entry.mjs`: it points `fetch` at the pretend
 * services (the real plugins only ever talk to api.notion.com and slack.com) or, for browser-automation, allows 127.0.0.x as a
 * "public" host (that switch exists only in tests). Everything else is the plugin's own code.
 */
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { startFakeLlm } from "./fakes/fake-llm.mjs";
import { NOTION_IDS, startFakeNotion } from "./fakes/fake-notion.mjs";
import { startFakeSlack } from "./fakes/fake-slack.mjs";
import { startLabSite } from "./fakes/lab-site.mjs";
import { pretendModel, trackingPlanRows } from "./fakes/tracking-plan.mjs";

const repository = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
export const WORKFLOW = join(repository, "qa-tracking", "ga4-web.yaml");

const FETCH_ENTRY = (map) => `const map = ${JSON.stringify(map)};
const realFetch = globalThis.fetch;
globalThis.fetch = (input, init) => {
  let url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  for (const [from, to] of Object.entries(map)) if (url.startsWith(from)) url = to + url.slice(from.length);
  return realFetch(url, init);
};
await import("./plugin.mjs");
`;
// The live run uses the plugin exactly as shipped: the copy differs only in the manifest (no `domains`, see copyPlugin).
const REAL_ENTRY = `await import("./plugin.mjs");
`;
const BROWSER_ENTRY = `import { startPlugin } from "./lib/shared/operations.mjs";
import { installShutdownHandlers } from "./lib/shutdown.mjs";
import { createPluginDefinition } from "./definition.mjs";
const pluginDefinition = createPluginDefinition({ allowedTestHosts: ["127.0.0.1", "127.0.0.2"] });
const shutdown = installShutdownHandlers({ closeAllClients: pluginDefinition.closeAllClients, waitForRunningOperations: pluginDefinition.waitForRunningOperations });
await startPlugin(pluginDefinition);
await shutdown("host closed the connection", { letRunningFinish: true });
`;

/**
 * Which graphrt to use: QA_TRACKING_GRAPHRT, else `graphrt` on the PATH when it is new enough for the plugins' manifests (0.13+).
 *
 * @returns Path or null when none is usable (Promise<string | null>)
 */
export async function findGraphrt() {
  const candidate = process.env.QA_TRACKING_GRAPHRT || "graphrt";
  const version = await run(candidate, ["--version"], {});
  const match = /graphrt (\d+)\.(\d+)/.exec(version.output);
  return version.code === 0 && match && (Number(match[1]) > 0 || Number(match[2]) >= 13) ? candidate : null;
}

/** Runs a command to the end without blocking this process (the pretend services live in it and must keep answering). */
export function run(command, args, { env = process.env, cwd } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, args, { env, cwd });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("error", (error) => resolve({ code: -1, output: String(error) }));
    const timer = setTimeout(() => child.kill("SIGKILL"), 280000);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, output });
    });
  });
}

async function copyPlugin(name, destination, entry) {
  const source = join(repository, name);
  await cp(source, join(destination, name), { recursive: true, filter: (path) => !/[\\/](test|node_modules|\.local-browsers)([\\/]|$)/.test(path.slice(source.length)) });
  if (existsSync(join(source, "node_modules"))) await symlink(join(source, "node_modules"), join(destination, name, "node_modules"));
  const manifestPath = join(destination, name, "graphrt-plugin.json");
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  // graphrt 0.18 tunnels a plugin that lists `domains` through its proxy, which refuses loopback addresses: the copy keeps `network: true` and drops the list.
  const { domains, ...permissions } = manifest.permissions ?? {};
  await writeFile(manifestPath, JSON.stringify({ ...manifest, permissions, args: ["plugin-test-entry.mjs"] }, null, 2));
  await writeFile(join(destination, name, "plugin-test-entry.mjs"), entry);
}

/**
 * Builds the world.
 *
 * @param options - `{rows, notionReadOnly, failUploads, model, live, pageSize}` (a small `pageSize` makes the workflow page through Notion); `live` is `{baseUrl, analyticsHost}`: use the plugin's real entry (no test hosts) and a real site instead of the pretend shop (object, optional)
 * @returns The pretend services, `start()`, `resume()`, `validate()` and `cleanup()` (Promise<object>)
 */
export async function startWorld({ rows = trackingPlanRows(), notionReadOnly = false, failUploads = false, model = pretendModel, live = null, pageSize = live ? 100 : 5 } = {}) {
  const [notion, slack, llm, site] = await Promise.all([startFakeNotion(rows, { readOnly: notionReadOnly, failUploads }), startFakeSlack(), startFakeLlm(model), live ? null : startLabSite()]);
  const directory = await mkdtemp(join(tmpdir(), "qa-tracking-"));
  const plugins = join(directory, "plugins");
  await mkdir(plugins);
  await copyPlugin("notion-api", plugins, FETCH_ENTRY({ "https://api.notion.com": notion.origin }));
  await copyPlugin("slack", plugins, FETCH_ENTRY({ "https://slack.com": slack.origin }));
  await copyPlugin("state-store", plugins, FETCH_ENTRY({}));
  await copyPlugin("browser-automation", plugins, live ? REAL_ENTRY : BROWSER_ENTRY);
  const home = join(directory, "home");
  await mkdir(home);
  // The folder must exist before graphrt starts the notion-api plugin: the sandbox grant for reading it is made when the plugin starts.
  await mkdir(join(directory, "shots"));
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    NOTION_TOKEN: "ntn_fake_token_for_tests",
    SLACK_BOT_TOKEN: "xoxb-fake-token-for-tests",
    OPENAI_API_KEY: "sk-fake-key-for-tests",
    OPENAI_BASE_URL: `${llm.origin}/v1`,
    BROWSER_AUTOMATION_ALLOWED_DOMAINS: live ? new URL(live.baseUrl).hostname : "127.0.0.1",
    BROWSER_AUTOMATION_SCREENSHOT_DIR: join(directory, "shots"),
    // upload_file reads a local file only from this folder: the one the screenshots are written to.
    NOTION_API_UPLOAD_DIR: join(directory, "shots"),
    GRAPHRT_PLUGIN_NOTION_API__UPLOAD_DIR: join(directory, "shots"),
    BROWSER_AUTOMATION_RESPECT_ROBOTS: live ? "1" : "0",
    BROWSER_AUTOMATION_MIN_ACTION_INTERVAL_MS: "100",
    STATE_STORE_DIR: join(directory, "state"),
  };
  const graphrt = await findGraphrt();
  const snapshot = join(directory, "snapshot.json");
  const baseInputs = ["--input", `database_id=${NOTION_IDS.database}`, "--input", `base_url=${live ? live.baseUrl : site.origin}`, "--input", "slack_channel=#qa-tracking", "--input", `page_size=${pageSize}`, "--input", `analytics_host=${live ? live.analyticsHost : site.analyticsHost}`];
  const common = ["--plugins", plugins, "--no-default-plugins", "--snapshot-out", snapshot, "--timeout-ms", "240000"];
  return {
    notion, slack, llm, site, directory, graphrt,
    /** Runs the workflow from the start. */
    start: () => run(graphrt, ["run", WORKFLOW, ...common, ...baseInputs], { env }),
    /** Answers the pause the last run (or resume) stopped at. */
    resume: (node, action, values = {}) => run(graphrt, ["run", WORKFLOW, ...common, ...baseInputs, "--resume", snapshot, "--resume-input", `${node}=${JSON.stringify({ action, values })}`], { env }),
    validate: () => run(graphrt, ["validate", WORKFLOW, "--plugins", plugins, "--no-default-plugins"], { env }),
    async cleanup() {
      await Promise.all([notion.close(), slack.close(), llm.close(), site?.close()]);
      await rm(directory, { recursive: true, force: true });
    },
  };
}

/** The node a paused run waits at, from graphrt's output, or null when it finished. */
export function pausedAt(output) {
  return /waiting: human_input \(node `([^`]+)`\)/.exec(output)?.[1] ?? null;
}
