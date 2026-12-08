/**
 * telegram-bot plugin definition: a Telegram bot through the official Bot API
 * (https://core.telegram.org/bots/api). Updates are read by long polling (get_updates);
 * webhook management is node-only.
 *
 * Agent policy (README "Agent policy"): sending, forwarding and editing need TELEGRAM_TOOL_ALLOW_SEND=1 as tools and
 * every target chat in TELEGRAM_TOOL_RECIPIENT_ALLOWLIST; delete_message is node only.
 */
import { applyAgentPolicy, makeNodeOnly, requireToolSend, wrapEach } from "./lib/agent-send-policy.mjs";
import { checkChatId } from "./lib/arguments.mjs";
import { createTelegramClient } from "./lib/client.mjs";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";
import { apiRequestOperation } from "./operations/api-request.mjs";
import { buildEditTarget, editingOperations } from "./operations/editing.mjs";
import { infoOperations } from "./operations/info.mjs";
import { sendingOperations } from "./operations/sending.mjs";
import { updateOperations } from "./operations/updates.mjs";
import { webhookOperations } from "./operations/webhook.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";

export const SEND_OPT_IN_ENV = "TELEGRAM_TOOL_ALLOW_SEND";
export const RECIPIENT_ALLOWLIST_ENV = "TELEGRAM_TOOL_RECIPIENT_ALLOWLIST";
export const TOOL_SEND_OPERATIONS = ["send_message", "send_photo", "send_document", "forward_message"];

const sendPolicy = (targetChats) => requireToolSend({
  optInEnv: SEND_OPT_IN_ENV,
  recipients: { allowlistEnv: RECIPIENT_ALLOWLIST_ENV, entryKind: "id", of: targetChats },
});
// The chat a send or forward writes to (`chat_id`, required by the schema).
const requireAllowedChat = sendPolicy((args) => [String(checkChatId(args.chat_id))]);
// An inline message (inline_message_id) names no chat to check, so agent tools cannot edit one.
const requireAllowedEditChat = sendPolicy((args) => {
  const target = buildEditTarget(args);
  if (target.chat_id !== undefined) return [String(target.chat_id)];
  throw new PluginError("Agent tools cannot edit inline messages (inline_message_id names no chat to check against the allowlist); use a workflow node", { kind: "permission_denied" });
});

const operations = [...updateOperations, ...sendingOperations, ...editingOperations, ...infoOperations, ...webhookOperations, apiRequestOperation];

const basePluginDefinition = {
  name: "telegram-bot",
  // Declared for the plugin sandbox (graphrt plugin-sandbox.md): the one API host this plugin calls, no other program.
  sandbox: { domains: ["api.telegram.org"], exec: false },
  version: "1.0.0",
  description: "Telegram Bot API: read updates, send messages, photos and documents, edit and delete messages, answer button presses, manage the webhook",
  tokenEnv: "TELEGRAM_BOT_TOKEN",
  extraEnv: ["TELEGRAM_WEBHOOK_SECRET", SEND_OPT_IN_ENV, RECIPIENT_ALLOWLIST_ENV],
  createClient: createTelegramClient,
  operations: applyAgentPolicy(operations, {
    ...wrapEach(TOOL_SEND_OPERATIONS, requireAllowedChat),
    edit_message_text: requireAllowedEditChat,
    delete_message: makeNodeOnly,
  }),
};

// What each tool does besides answering (manifest `effects`): hosts make an agent ask a person before `send` and `pay`.
export const pluginDefinition = withToolEffects(basePluginDefinition, {
  read: ["get_updates", "get_me", "get_chat", "get_chat_member_count", "api_request"],
  write: ["send_chat_action", "answer_callback_query"],
  send: ["send_message", "send_photo", "send_document", "edit_message_text", "forward_message"],
});
