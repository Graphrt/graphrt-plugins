/**
 * whatsapp-web plugin definition: the user's personal WhatsApp through
 * WhatsApp Web in a headless Chromium (Playwright) with a persistent profile.
 *
 * There is no API token: `resolveAccessToken` returns "local" and
 * `createClient` returns the cached browser driver for the profile directory.
 *
 * Agent policy (README "Agent policy"): send_message and send_file need WHATSAPP_WEB_TOOL_ALLOW_SEND=1 as tools and
 * a `phone` in WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST; tools cannot send by `chat_name`. Workflow nodes are not limited.
 */
import { applyAgentPolicy, requireToolSend, wrapEach } from "./lib/agent-send-policy.mjs";
import { createClientFactory } from "./lib/client.mjs";
import { createOperationTracker } from "./lib/operation-tracker.mjs";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";
import { chatOperations } from "./operations/chats.mjs";
import { resolveChatTarget } from "./operations/common.mjs";
import { sendingOperations } from "./operations/sending.mjs";
import { sessionOperations } from "./operations/session.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

export const SEND_OPT_IN_ENV = "WHATSAPP_WEB_TOOL_ALLOW_SEND";
export const RECIPIENT_ALLOWLIST_ENV = "WHATSAPP_WEB_TOOL_RECIPIENT_ALLOWLIST";

// A chat name is whatever a contact or group is called, which an allowlist cannot pin down: tools send by phone only.
function toolRecipients(args) {
  const target = resolveChatTarget(args);
  if (target.phone) return [`+${target.phone}`];
  throw new PluginError(`Agent tools may only send to a \`phone\` listed in ${RECIPIENT_ALLOWLIST_ENV}, not by \`chat_name\`; pass the phone number or use a workflow node`, {
    kind: "permission_denied",
  });
}

const requireAllowedRecipient = requireToolSend({
  optInEnv: SEND_OPT_IN_ENV,
  recipients: { allowlistEnv: RECIPIENT_ALLOWLIST_ENV, entryKind: "phone", of: toolRecipients },
});
const guardedSendingOperations = applyAgentPolicy(sendingOperations, wrapEach(["send_message", "send_file"], requireAllowedRecipient));

/**
 * Builds the plugin definition, optionally with injected side effects (tests).
 *
 * @param dependencies - See createClientFactory (object, optional)
 * @returns Plugin definition plus `closeAllClients()` and `waitForRunningOperations(timeoutMs)`
 *   for shutdown (object)
 */
export function createPluginDefinition(dependencies = {}) {
  const { createClient, closeAllClients } = createClientFactory(dependencies);
  const operationTracker = createOperationTracker();
  const trackOperation = (operation) => ({ ...operation, run: (runContext) => operationTracker.track(() => operation.run(runContext)) });
  return {
    name: "whatsapp-web",
    version: "0.3.3-experimental.1",
    description: "Your personal WhatsApp through WhatsApp Web in a headless browser: read chats and messages, send text and files (low volume, rate limited)",
    tokenEnv: "WHATSAPP_WEB_PROFILE_DIR",
    extraEnv: [
      "WHATSAPP_WEB_IDLE_MINUTES",
      "WHATSAPP_WEB_MIN_SEND_INTERVAL_SECONDS",
      "WHATSAPP_WEB_DAILY_SEND_LIMIT",
      "WHATSAPP_WEB_ALLOWED_FILE_DIRS",
      SEND_OPT_IN_ENV,
      RECIPIENT_ALLOWLIST_ENV,
    ],
    // One browser page per profile: operations are serialised anyway. Login takes at most 240 s + 8 s settle + browser start.
    limits: { timeout_ms: 300000, max_concurrency: 1 },
    resolveAccessToken: () => "local",
    createClient,
    closeAllClients,
    waitForRunningOperations: (timeoutMs) => operationTracker.waitForIdle(timeoutMs),
    operations: [...sessionOperations, ...chatOperations, ...guardedSendingOperations].map(trackOperation),
  };
}

const basePluginDefinition = createPluginDefinition();

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: ["get_status", "list_chats", "search_chats", "read_messages"],
  send: ["send_message", "send_file"],
});
