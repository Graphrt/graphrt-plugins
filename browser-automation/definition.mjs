/**
 * browser-automation plugin definition: act on websites the owner allowlists, in a real Chromium (Playwright).
 *
 * There is no API token: `resolveAccessToken` returns "local" and `createClient` returns the cached client
 * (session manager, browser host, host guard, robots.txt checker, action log). Security model: see README.md.
 * Every operation is a workflow node and an agent tool except `login`, `logout` and the recorder's `record_start`, `record_status`,
 * `record_pause`, `record_resume` and `record_stop` (node only; `headed` and `highlight` of `open` are node only too); clicks, typing, key presses and
 * selections additionally need BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1 when an agent calls them, and an agent may only open
 * the saved logins listed in BROWSER_AUTOMATION_TOOL_PROFILES.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { createClientFactory } from "./lib/client.mjs";
import { createOperationTracker } from "./lib/operation-tracker.mjs";
import { BROWSERS_DIR_GRANT, ENV, FOLDER_GRANTS } from "./lib/settings.mjs";
import { interactOperations } from "./operations/interact.mjs";
import { networkOperations } from "./operations/network.mjs";
import { profileOperations } from "./operations/profile.mjs";
import { readingOperations } from "./operations/reading.mjs";
import { recordOperations } from "./operations/record.mjs";
import { sessionOperations } from "./operations/session.mjs";

export const PLUGIN_VERSION = "0.1.0-experimental.12";
const INPUT_OPERATION_NAMES = new Set(["click", "type", "press", "select", "drag"]);

// Every tool is classified. A click, a typed value or a key press can submit a form, send a message or delete data
// on the site, so those four count as `send` as well as `write`: graphrt 1.0 asks a person before an agent runs them.
const TOOL_EFFECTS = {
  read: ["open", "snapshot", "wait_for", "extract", "screenshot", "network_log", "close", "session_status", "goto", "scroll"],
  // `open` with a profile carries the owner's identity into the page, so the tool counts as a write too.
  write: ["open", "goto", "click", "type", "press", "select", "drag"],
  send: ["click", "type", "press", "select", "drag"],
};

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - See createClientFactory (object, optional)
 * @returns Plugin definition plus `closeAllClients()` and `waitForRunningOperations(timeoutMs)` for shutdown (object)
 */
export function createPluginDefinition(dependencies = {}) {
  const { createClient, closeAllClients } = createClientFactory(dependencies);
  const operationTracker = createOperationTracker();
  const operations = [...sessionOperations, ...profileOperations, ...recordOperations, ...interactOperations, ...readingOperations, ...networkOperations].map(gateInputOperation).map((operation) => ({
    ...operation,
    run: (runContext) => operationTracker.track(() => operation.run(runContext)),
  }));
  const definition = {
    name: "browser-automation",
    version: PLUGIN_VERSION,
    description:
      "Act on allowlisted websites in a real Chromium: open a page, read it as structured text, click, type, press keys, select, wait, extract values and take screenshots. Check which analytics events a page really sent (a read-only, masked request summary). Record what you do in a visible window as a ready-to-edit workflow. Domains must be allowlisted; saved logins are made by hand and stored encrypted; no JavaScript, uploads, downloads or bot-detection evasion.",
    tokenEnv: ENV.allowedDomains,
    extraEnv: [
      ENV.screenshotDir, ENV.respectRobots, ENV.toolAllowInput, ENV.maxActions, ENV.maxSessionMinutes, ENV.sessionIdleSeconds,
      ENV.maxSessions, ENV.maxNavigationsPerMinute, ENV.minActionIntervalMs, ENV.maxDownloadMb, ENV.auditFile, ENV.strictSubresources,
      ENV.stateDir, ENV.sessionKey, ENV.toolProfiles, ENV.recordingsDir,
      // The screen a visible window opens on (login, recorder, `headed`). graphrt gives a process only the variables its manifest
      // lists, so without these a window cannot find the display on Linux.
      "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY",
      // The folder grants of graphrt's plugin sandbox: a person who sets one has also said where the folder is.
      ...Object.values(FOLDER_GRANTS),
      // Where Chromium is installed: the sandbox grant (read and start programs from it) and the variable Playwright reads.
      BROWSERS_DIR_GRANT, "PLAYWRIGHT_BROWSERS_PATH",
    ],
    // graphrt's plugin sandbox (`--plugin-sandbox enforce`, Linux, graphrt 0.18.0 or newer). Every path is a folder the person who
    // runs graphrt chose by setting the variable; one that is not set grants nothing. `display` is for login, the recorder and
    // `headed` sessions (a window on the screen graphrt runs in); `exec` is the Chromium folders of a Playwright install.
    sandbox: {
      display: true,
      exec: [`\${${BROWSERS_DIR_GRANT}}/chromium*-*`],
      fs: {
        // The browsers, and the two parts of /sys Chromium's GPU process cannot start without (measured; /proc is graphrt's own, narrowed one).
        read: [`\${${BROWSERS_DIR_GRANT}}`, "/sys/devices", "/sys/bus"],
        write: Object.values(FOLDER_GRANTS).map((grant) => `\${${grant}}`),
      },
    },
    // timeout_seconds (max 60) + 25 s for browser start and reading stays under the 90 s tool deadline.
    limits: { timeout_ms: 100000, max_concurrency: 4 },
    resolveAccessToken: () => "local",
    createClient,
    closeAllClients,
    waitForRunningOperations: (timeoutMs) => operationTracker.waitForIdle(timeoutMs),
    operations,
  };
  return withToolEffects(definition, TOOL_EFFECTS);
}

// A node is a deliberate workflow step; an agent tool needs the opt-in on top of the allowlist.
function gateInputOperation(operation) {
  if (!INPUT_OPERATION_NAMES.has(operation.name)) return operation;
  return {
    ...operation,
    toolOptInEnv: ENV.toolAllowInput,
    run: (context) => {
      if (context.source === "tool") context.client.requireOptIn(ENV.toolAllowInput, `Agent tool \`${operation.name}\` (it can click, type or submit on the site)`);
      return operation.run(context);
    },
  };
}

export const pluginDefinition = createPluginDefinition();
