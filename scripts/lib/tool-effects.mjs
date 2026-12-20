/**
 * Rules for tool `effects` (graphrt docs/plugin-manifest.md, `tools[].effects`), checked by
 * scripts/check-tool-effects.mjs in `npm run check`:
 *
 * - a tool behind a send gate needs effects `send`: a recipient allowlist (`toolRecipientAllowlistEnv`, set by
 *   shared/optional/lib/agent-send-policy.mjs) or an opt-in env named `<PLUGIN>_TOOL_ALLOW_SEND|POST|DM|PUBLISH`
 *   (`toolOptInEnv`, set by the agent-send-policy wrappers and by declarative `toolPolicy`);
 * - a tool behind a payment gate (`<PLUGIN>_TOOL_ALLOW_PAYMENT(S)|PAYMENT_INTENTS|PAYMENT_LINKS|ORDERS|INVOICES`)
 *   needs effects `pay`;
 * - a plugin that declares effects declares them on every tool, so none is left looking harmless by omission;
 * - a tool whose name starts with a verb that changes data (`create_`, `update_`, `delete_`, `insert_`, ...) declares
 *   `write`, `send` or `pay`, never only `read`: an agent with `ask_before_effects: [write]` asks before it.
 *
 * Without effects `send`, a host that understands effects would let an agent send without asking a person, even
 * though the plugin's own gate says the call reaches people.
 */
import { TOOL_EFFECTS, assertToolEffects } from "../../shared/lib/operations.mjs";

export const SEND_GATE_ENV_PATTERN = /_TOOL_ALLOW_(SEND|POST|DM|PUBLISH)$/;
/** First words of tool names that change data the service keeps. */
export const CHANGING_VERBS = ["create", "update", "delete", "insert", "upsert", "remove", "replace", "edit", "modify", "patch", "put", "upload"];
const CHANGING_EFFECTS = ["write", "send", "pay"];
/**
 * `plugin/tool` named like a change that only reads: `create_lead_download_task` starts an export of existing leads; the
 * image edits make a new image file from the one they are given, which stays as it was.
 */
export const READS_DESPITE_ITS_NAME = [
  "tiktok-ads/create_lead_download_task",
  "openai-images/edit_image",
  "openai-images/edit_image_from_references",
  "stability-ai/remove_background",
];
/**
 * Names of tools that ask a model for an answer (a completion, embeddings, a moderation verdict, speech, a transcript, a
 * prediction): `create_` is the API's verb, and nothing the service keeps changes, so `read` alone is right.
 */
export const MODEL_ANSWER_NAME = /^create_(response|(chat_|fim_)?completion|embeddings|moderation|speech|transcription|translation|prediction)$/;

export const PAY_GATE_ENV_PATTERN = /_TOOL_ALLOW_(PAYMENTS?|PAYMENT_INTENTS|PAYMENT_LINKS|ORDERS|INVOICES)$/;

/**
 * Lists the effect problems of one plugin definition.
 *
 * @param pluginDefinition - Plugin definition as definition.mjs exports it (object)
 * @returns Human-readable problems, each naming the plugin and tool; empty when it is fine (string[])
 *
 * @example
 * findToolEffectProblems({ name: "x", operations: [{ name: "send", toolOptInEnv: "X_TOOL_ALLOW_SEND" }] });
 * // ["x: tool `send` is behind the send gate X_TOOL_ALLOW_SEND but its effects lack `send` ..."]
 */
export function findToolEffectProblems(pluginDefinition) {
  const tools = pluginDefinition.operations.filter((operation) => !operation.nodeOnly);
  const problems = [];
  for (const tool of tools) {
    try {
      assertToolEffects(pluginDefinition.name, tool);
    } catch (error) {
      problems.push(error.message);
      continue;
    }
    const effects = tool.effects ?? [];
    const sendGate = tool.toolRecipientAllowlistEnv ?? (SEND_GATE_ENV_PATTERN.test(tool.toolOptInEnv ?? "") ? tool.toolOptInEnv : undefined);
    if (sendGate && !effects.includes("send")) {
      problems.push(`${pluginDefinition.name}: tool \`${tool.name}\` is behind the send gate ${sendGate} but its effects lack \`send\`, so an agent would send without asking; add it to \`send\` in withToolEffects`);
    }
    const firstWord = tool.name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/)[0]?.toLowerCase();
    const readsDespiteItsName = READS_DESPITE_ITS_NAME.includes(`${pluginDefinition.name}/${tool.name}`) || MODEL_ANSWER_NAME.test(tool.name);
    if (effects.length > 0 && CHANGING_VERBS.includes(firstWord) && !readsDespiteItsName && !effects.some((effect) => CHANGING_EFFECTS.includes(effect))) {
      problems.push(`${pluginDefinition.name}: tool \`${tool.name}\` changes data by its name but its effects are only ${effects.join(", ")}; add it to \`write\` (or \`send\` / \`pay\`) in withToolEffects`);
    }
    if (PAY_GATE_ENV_PATTERN.test(tool.toolOptInEnv ?? "") && !effects.includes("pay")) {
      problems.push(`${pluginDefinition.name}: tool \`${tool.name}\` is behind the payment gate ${tool.toolOptInEnv} but its effects lack \`pay\`; add it to \`pay\` in withToolEffects`);
    }
  }
  const withEffects = tools.filter((tool) => tool.effects?.length);
  if (withEffects.length > 0 && withEffects.length < tools.length) {
    const missing = tools.filter((tool) => !tool.effects?.length).map((tool) => tool.name);
    problems.push(`${pluginDefinition.name}: some tools declare effects but these do not: ${missing.join(", ")} (one of ${TOOL_EFFECTS.join(", ")} each)`);
  }
  return problems;
}
