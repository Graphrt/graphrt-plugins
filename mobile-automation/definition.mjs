/**
 * mobile-automation plugin definition: drive an Android or iOS app through Appium (UiAutomator2 / XCUITest) and read
 * the analytics events (Firebase / GA4 for apps) it logs, for QA of event tracking.
 *
 * There is no API token: `resolveAccessToken` returns "local" and `createClient` returns the cached client. Programs:
 * only adb, appium and xcrun, started with an argument array and never a shell (lib/process-runner.mjs, lib/commands.mjs).
 * The owner lists the apps (and optionally devices and build folders); one device runs one job at a time (lib/device-lock.mjs).
 * Every operation is a workflow node and an agent tool; tap, type, deeplink, scroll_to and swipe additionally need
 * MOBILE_AUTOMATION_TOOL_ALLOW_INPUT=1 when an agent calls them.
 */
import { withToolEffects } from "./lib/shared/operations.mjs";
import { createClientFactory } from "./lib/client.mjs";
import { ENV, listEnvironmentVariables } from "./lib/settings.mjs";
import { eventOperations } from "./operations/events.mjs";
import { interactOperations } from "./operations/interact.mjs";
import { sessionOperations } from "./operations/session.mjs";

export const PLUGIN_VERSION = "0.1.0-experimental.1";
const INPUT_OPERATION_NAMES = new Set(["deeplink", "tap", "type", "scroll_to", "swipe"]);

// A tap, a typed value or a deep link can buy, send or delete in the app, so those count as `send` as well as `write`:
// graphrt asks a person before an agent runs them. Scrolling and swiping only move the screen.
const TOOL_EFFECTS = {
  read: ["session_status", "capture_events", "screenshot", "close"],
  write: ["open", "deeplink", "tap", "type", "scroll_to", "swipe"],
  send: ["deeplink", "tap", "type"],
};

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - See createClientFactory (object, optional)
 * @returns Plugin definition plus `closeAllClients()` for shutdown (object)
 */
export function createPluginDefinition(dependencies = {}) {
  const { createClient, closeAllClients } = createClientFactory(dependencies);
  const operations = [...sessionOperations, ...interactOperations, ...eventOperations].map(gateInputOperation);
  const definition = {
    name: "mobile-automation",
    version: PLUGIN_VERSION,
    description:
      "QA of analytics tracking in Android and iOS apps: open an app on an emulator or simulator (Appium + adb, iOS experimental), tap, type, scroll, swipe, open deep links and take screenshots, and read the Firebase/GA4 events the app logged (name and parameters, with a cursor) from logcat or the simulator log. Apps must be allowlisted, one device runs one job at a time, and nothing runs through a shell.",
    tokenEnv: ENV.allowedApps,
    extraEnv: listEnvironmentVariables().filter((name) => name !== ENV.allowedApps),
    // A session can wait for an Appium start (up to 180 s) and a build install (up to 300 s) inside `open`.
    limits: { timeout_ms: 600000, max_concurrency: 4 },
    resolveAccessToken: () => "local",
    createClient,
    closeAllClients,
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
      if (context.source === "tool") context.client.requireOptIn(ENV.toolAllowInput, `Agent tool \`${operation.name}\` (it can tap, type or open links in the app)`);
      return operation.run(context);
    },
  };
}

export const pluginDefinition = createPluginDefinition();
