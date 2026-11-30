/**
 * Agent tool gates for hand-written plugins that send messages or change public data: the hand-written form of the
 * declarative layer's `toolPolicy: "optIn:<ENV>"` and `nodeOnly`, plus a recipient allowlist for sends.
 *
 * - `requireToolOptIn(env)` refuses tool calls (`source: "tool"`) unless `env` is exactly "1".
 * - `requireToolSend({optInEnv, recipients})` adds a recipient allowlist to the opt-in: the allowlist env must be
 *   set and hold every recipient the call names. Unset or empty refuses every tool send, so turning on the opt-in
 *   alone never lets an agent message arbitrary people. A call whose recipients cannot be told refuses too.
 * - `makeNodeOnly` hides an operation from tools altogether (deletes and other irreversible actions).
 * - For declarative plugins, whose `toolPolicy: "optIn:<ENV>"` already checks the opt-in: `guardRecipients` checks
 *   the recipients only, and `normalizeE164` normalises phone numbers for every caller.
 *
 * Workflow nodes are never limited: their author chose the action. Every refusal happens before any request.
 *
 * The wrappers mark the operation with the envs that gate it (`toolOptInEnv`, `toolRecipientAllowlistEnv`), so
 * `npm run check` (scripts/check-tool-effects.mjs) can require effects `send` on every tool behind a send gate.
 * An operation that calls `assertToolOptIn` itself sets `toolOptInEnv` by hand.
 *
 * Allowlist formats (comma-separated):
 * - phone: full E.164 numbers, matched exactly ("+6281234567890"), or explicit prefixes with a trailing "*"
 *   ("+62812*"). A prefix needs at least 4 digits after "+": "+1*" or "+62*" would let an agent text a whole
 *   country, the classic SMS toll-fraud (pumping) pattern, so such entries are refused.
 * - id: exact ids, e.g. Telegram chat ids "-1001234567890, @mychannel" or a buyer id "123456".
 *
 * Kept once in shared/optional and copied by `npm run sync` into the plugins shared/optional/plugins.json names.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";

const PHONE_FORMATTING_PATTERN = /[\s\-().]/g;
const E164_PATTERN = /^\+[1-9]\d{6,14}$/;
const PHONE_PREFIX_PATTERN = /^\+(\d*)\*$/;
const MIN_PREFIX_DIGITS = 4;
const MAX_PREFIX_DIGITS = 14;
const ID_ENTRY_PATTERN = /^[A-Za-z0-9_\-@.:]{1,100}$/;
const ENTRY_KINDS = new Set(["phone", "id"]);

/**
 * Normalises a phone number to E.164 ("+" and 7-15 digits). The "+" is required: a national number such as
 * "0812..." or bare digits could be read with the wrong country code and reach a stranger.
 *
 * @param rawNumber - Number such as "+62 812-3456-7890" (string)
 * @param argumentName - Parameter name for the message (string)
 * @returns E.164 number, e.g. "+6281234567890" (string)
 * @throws PluginError kind `invalid_input` - No leading "+", or not 7-15 digits
 *
 * @example
 * normalizeE164("+62 812-3456-7890", "to"); // "+6281234567890"
 */
export function normalizeE164(rawNumber, argumentName) {
  const compactNumber = String(rawNumber ?? "").replace(PHONE_FORMATTING_PATTERN, "");
  if (!E164_PATTERN.test(compactNumber)) {
    throw new PluginError(
      `\`${argumentName}\` must be an E.164 number starting with + and the country code (7-15 digits, e.g. "+6281234567890" rather than "081234567890"), got ${JSON.stringify(String(rawNumber ?? "").slice(0, 40))}`,
      { kind: "invalid_input" },
    );
  }
  return compactNumber;
}

/**
 * Refuses a tool call when the opt-in env is not exactly "1". Nodes always pass.
 *
 * @param context - Operation context `{source, environment}` (object)
 * @param operationName - Operation name, for the message (string)
 * @param optInEnv - Env that must be "1", e.g. "TELEGRAM_TOOL_ALLOW_SEND" (string)
 * @returns Nothing
 * @throws PluginError kind `permission_denied` - A tool call without the opt-in
 *
 * @example
 * assertToolOptIn({ source: "tool", environment: { X_TOOL_ALLOW_SEND: "1" } }, "send_message", "X_TOOL_ALLOW_SEND");
 */
export function assertToolOptIn({ source, environment }, operationName, optInEnv) {
  if (source !== "tool" || environment?.[optInEnv] === "1") return;
  throw new PluginError(`\`${operationName}\` is disabled for agent tools; set ${optInEnv}=1 to allow it, or use a workflow node`, {
    kind: "permission_denied",
  });
}

/**
 * Parses an allowlist env value.
 *
 * @param allowlistText - Env value (string, optional)
 * @param allowlistEnv - Env name, for the error message (string)
 * @param entryKind - "phone" (exact E.164 numbers or "+digits*" prefixes) or "id" (exact ids) (string)
 * @returns Entries; empty when unset (string[])
 * @throws PluginError kind `invalid_input` - An entry has the wrong format or is a too-broad prefix (a typo must
 *   not widen the list)
 *
 * @example
 * parseAllowlist("+62 812 3456 7890, +1555*", "X", "phone"); // ["+6281234567890", "+1555*"]
 */
export function parseAllowlist(allowlistText, allowlistEnv, entryKind) {
  const entries = String(allowlistText ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  return entries.map((entry) => (entryKind === "phone" ? parsePhoneEntry(entry, allowlistEnv) : parseIdEntry(entry, allowlistEnv)));
}

function parsePhoneEntry(entry, allowlistEnv) {
  const normalizedEntry = entry.replace(PHONE_FORMATTING_PATTERN, "");
  if (E164_PATTERN.test(normalizedEntry)) return normalizedEntry;
  const prefixMatch = PHONE_PREFIX_PATTERN.exec(normalizedEntry);
  if (prefixMatch && prefixMatch[1].length < MIN_PREFIX_DIGITS) {
    throw new PluginError(`${allowlistEnv}: prefix ${JSON.stringify(entry.slice(0, 40))} is too broad; a prefix needs at least 4 digits after "+" (e.g. "+62812*"), because a country-wide entry invites SMS toll fraud. List exact numbers where you can`, { kind: "invalid_input" });
  }
  if (prefixMatch && prefixMatch[1].length <= MAX_PREFIX_DIGITS) return normalizedEntry;
  throw new PluginError(`${allowlistEnv} must hold comma-separated E.164 numbers ("+6281234567890", matched exactly) or prefixes with a trailing * ("+62812*"); bad entry ${JSON.stringify(entry.slice(0, 40))}`, { kind: "invalid_input" });
}

function parseIdEntry(entry, allowlistEnv) {
  if (ID_ENTRY_PATTERN.test(entry)) return entry;
  throw new PluginError(`${allowlistEnv} must hold comma-separated plain ids (matched exactly); bad entry ${JSON.stringify(entry.slice(0, 40))}`, { kind: "invalid_input" });
}

/**
 * Whether a recipient matches an allowlist entry: phone entries ending in "*" by prefix, all others exactly.
 *
 * @param recipient - E.164 number or id (string)
 * @param allowlistEntries - From parseAllowlist (string[])
 * @param entryKind - "phone" or "id" (string)
 * @returns True when allowed (boolean)
 */
export function isRecipientAllowed(recipient, allowlistEntries, entryKind) {
  return allowlistEntries.some((entry) => (entryKind === "phone" && entry.endsWith("*") ? recipient.startsWith(entry.slice(0, -1)) : recipient === entry));
}

/**
 * Refuses a tool send whose recipients are not all in the allowlist. Nodes pass. When `policy.optInEnv` is given,
 * tool calls without that opt-in pass too, because the operation's own opt-in check refuses them with the opt-in
 * message.
 *
 * @param context - Operation context `{source, environment}` (object)
 * @param recipients - Every recipient of the send (string[])
 * @param policy - `{optInEnv?, allowlistEnv, entryKind}` (object)
 * @returns Nothing
 * @throws PluginError kind `permission_denied` - Allowlist unset, or a recipient outside it
 */
export function assertToolRecipientsAllowed({ source, environment }, recipients, { optInEnv, allowlistEnv, entryKind }) {
  if (source !== "tool" || (optInEnv && environment?.[optInEnv] !== "1")) return;
  const allowlistEntries = parseAllowlist(environment?.[allowlistEnv], allowlistEnv, entryKind);
  if (allowlistEntries.length === 0) {
    throw new PluginError(`Agent tools may only send to recipients listed in ${allowlistEnv}, which is not set; set it or use a workflow node`, { kind: "permission_denied" });
  }
  const refused = recipients.filter((recipient) => !isRecipientAllowed(recipient, allowlistEntries, entryKind));
  if (refused.length === 0) return;
  throw new PluginError(`Agent tools may only send to recipients in ${allowlistEnv}; not allowed: ${[...new Set(refused)].join(", ")}`, { kind: "permission_denied" });
}

/**
 * Wraps an operation so tool calls need the opt-in env; the description says so, as the declarative layer does.
 *
 * @param optInEnv - Env that must be "1" for tool calls (string)
 * @param extraCondition - Further condition for the description only, e.g. "the recipient is in X_ALLOWLIST"
 *   (string, optional; the operation checks it itself)
 * @returns `(operation) => operation` (function)
 *
 * @example
 * requireToolOptIn("YOUTUBE_TOOL_ALLOW_EDIT")(updateVideoOperation);
 */
export function requireToolOptIn(optInEnv, extraCondition) {
  const condition = extraCondition ? `${optInEnv}=1 and ${extraCondition}` : `${optInEnv}=1`;
  return (operation) => ({
    ...operation,
    toolOptInEnv: optInEnv,
    description: `${operation.description} (as an agent tool only when ${condition})`,
    run: async (context) => {
      assertToolOptIn(context, operation.name, optInEnv);
      return operation.run(context);
    },
  });
}

/**
 * Wraps a send: tool calls need the opt-in env and, when `recipients` is given, every recipient in its allowlist.
 *
 * @param policy - Send policy (object)
 * @param policy.optInEnv - Env that must be "1", e.g. "TELEGRAM_TOOL_ALLOW_SEND" (string)
 * @param policy.recipients - `{allowlistEnv, entryKind, of}` (object, optional): `of(args)` returns the call's
 *   recipients in the allowlist's format (string[]); it may throw `invalid_input` for a malformed target, or
 *   `permission_denied` for a target tools may not use
 * @returns `(operation) => operation` (function)
 * @throws Error - `entryKind` is not "phone" or "id", or `of` is not a function (a plugin bug)
 *
 * @example
 * requireToolSend({ optInEnv: "X_TOOL_ALLOW_SEND", recipients: { allowlistEnv: "X_TOOL_RECIPIENT_ALLOWLIST", entryKind: "id", of: (args) => [String(args.chat_id)] } })(sendOperation);
 */
export function requireToolSend({ optInEnv, recipients }) {
  if (recipients && (!ENTRY_KINDS.has(recipients.entryKind) || typeof recipients.of !== "function")) {
    throw new Error(`requireToolSend(${optInEnv}): recipients needs entryKind "phone" or "id" and an of(args) function`);
  }
  const condition = recipients ? `${optInEnv}=1 and every recipient is in ${recipients.allowlistEnv}` : `${optInEnv}=1`;
  return (operation) => ({
    ...operation,
    toolOptInEnv: optInEnv,
    ...(recipients ? { toolRecipientAllowlistEnv: recipients.allowlistEnv } : {}),
    description: `${operation.description} (as an agent tool only when ${condition})`,
    run: async (context) => {
      assertToolOptIn(context, operation.name, optInEnv);
      if (recipients && context.source === "tool") assertToolSendRecipients(context, recipients.of(context.args ?? {}), recipients);
      return operation.run(context);
    },
  });
}

// The opt-in already passed. Unlike a declarative plugin's send, a call whose recipient cannot be told is refused.
function assertToolSendRecipients(context, recipients, { allowlistEnv, entryKind }) {
  if (recipients.length === 0 && parseAllowlist(context.environment?.[allowlistEnv], allowlistEnv, entryKind).length > 0) {
    throw new PluginError(`Agent tools may only send to recipients in ${allowlistEnv}, and this call names none that can be checked; use a workflow node`, { kind: "permission_denied" });
  }
  assertToolRecipientsAllowed(context, recipients, { allowlistEnv, entryKind });
}

/**
 * Wraps an operation: arguments are prepared (recipients normalised) and the recipients checked before it runs.
 * For declarative operations, whose `toolPolicy` checks the opt-in.
 *
 * @param operation - Operation to wrap (object)
 * @param prepareSend - `(args) => {args, recipients}`; may throw invalid_input (function)
 * @param policy - `{optInEnv, allowlistEnv, entryKind}` (object)
 * @returns Operation with a guarded run (object)
 */
export function guardRecipients(operation, prepareSend, policy) {
  return {
    ...operation,
    toolRecipientAllowlistEnv: policy.allowlistEnv,
    run: async (context) => {
      const { args, recipients } = prepareSend(context.args);
      assertToolRecipientsAllowed(context, recipients, policy);
      return operation.run({ ...context, args });
    },
  };
}

/**
 * Replaces operations of a definition with wrapped versions.
 *
 * @param definition - Plugin definition (object)
 * @param wrappers - `{operationName: (operation) => operation}` (object)
 * @returns New definition (object)
 * @throws Error - An operation to wrap does not exist (a typo in the plugin)
 */
export function wrapOperations(definition, wrappers) {
  const knownNames = new Set(definition.operations.map((operation) => operation.name));
  for (const operationName of Object.keys(wrappers)) {
    if (!knownNames.has(operationName)) throw new Error(`${definition.name}: no operation \`${operationName}\` to wrap`);
  }
  return { ...definition, operations: definition.operations.map((operation) => (wrappers[operation.name] ? wrappers[operation.name](operation) : operation)) };
}

/**
 * Makes an operation a workflow node only: it is never offered to an LLM as a tool.
 *
 * @param operation - Operation (object)
 * @returns Operation with `nodeOnly: true` (object)
 */
export function makeNodeOnly(operation) {
  return { ...operation, nodeOnly: true };
}

/**
 * Applies a policy wrapper to the named operations.
 *
 * @param operations - Plugin operations (object[])
 * @param wrappersByName - `{operationName: (operation) => operation}` (object)
 * @returns New operation list in the same order (object[])
 * @throws Error - A named operation does not exist (a typo would silently leave it unguarded)
 */
export function applyAgentPolicy(operations, wrappersByName) {
  const knownNames = new Set(operations.map((operation) => operation.name));
  const unknownNames = Object.keys(wrappersByName).filter((operationName) => !knownNames.has(operationName));
  if (unknownNames.length > 0) throw new Error(`agent policy names unknown operations: ${unknownNames.join(", ")}`);
  return operations.map((operation) => (wrappersByName[operation.name] ? wrappersByName[operation.name](operation) : operation));
}

/**
 * Builds the wrapper map for a group of operations that share one wrapper.
 *
 * @param operationNames - Operation names (string[])
 * @param wrapper - `(operation) => operation` (function)
 * @returns `{operationName: wrapper}` (object)
 */
export function wrapEach(operationNames, wrapper) {
  return Object.fromEntries(operationNames.map((operationName) => [operationName, wrapper]));
}
