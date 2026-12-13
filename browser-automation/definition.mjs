/**
 * browser-automation plugin definition: act on websites the owner allowlists, in a real Chromium (Playwright).
 *
 * There is no API token: `resolveAccessToken` returns "local" and `createClient` returns the cached client
 * (session manager, browser host, host guard, robots.txt checker, action log). Security model: see README.md.
 * Every operation is a workflow node and an agent tool; clicks, typing, key presses and selections additionally need
 * BROWSER_AUTOMATION_TOOL_ALLOW_INPUT=1 when an agent calls them.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { createClientFactory } from "./lib/client.mjs";
import { createOperationTracker } from "./lib/operation-tracker.mjs";
import { ENV } from "./lib/settings.mjs";
import { interactOperations } from "./operations/interact.mjs";
import { readingOperations } from "./operations/reading.mjs";
import { sessionOperations } from "./operations/session.mjs";

export const PLUGIN_VERSION = "0.1.0-experimental.1";
const INPUT_OPERATION_NAMES = new Set(["click", "type", "press", "select"]);

// Every tool is classified. A click, a typed value or a key press can submit a form, send a message or delete data
// on the site, so those four count as `send` as well as `write`: graphrt 1.0 asks a person before an agent runs them.
const TOOL_EFFECTS = {
  read: ["open", "snapshot", "wait_for", "extract", "screenshot", "close"],
  write: ["click", "type", "press", "select"],
  send: ["click", "type", "press", "select"],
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
  const operations = [...sessionOperations, ...interactOperations, ...readingOperations].map(gateInputOperation).map((operation) => ({
    ...operation,
    run: (runContext) => operationTracker.track(() => operation.run(runContext)),
  }));
  const definition = {
    name: "browser-automation",
    version: PLUGIN_VERSION,
    description:
      "Act on allowlisted websites in a real Chromium: open a page, read it as structured text, click, type, press keys, select, wait, extract values and take screenshots. Domains must be allowlisted; no JavaScript, uploads, downloads or bot-detection evasion.",
    tokenEnv: ENV.allowedDomains,
    extraEnv: [
      ENV.screenshotDir, ENV.respectRobots, ENV.toolAllowInput, ENV.maxActions, ENV.maxSessionMinutes, ENV.sessionIdleSeconds,
      ENV.maxSessions, ENV.maxNavigationsPerMinute, ENV.minActionIntervalMs, ENV.maxDownloadMb, ENV.auditFile, ENV.strictSubresources,
    ],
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
