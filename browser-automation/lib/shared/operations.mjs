/**
 * Turns a declarative plugin definition into graphrt nodes, tools and a manifest.
 *
 * A plugin definition looks like:
 *   {
 *     name, version, description,
 *     tokenEnv: "META_ACCESS_TOKEN",          // env var holding the default token
 *     extraEnv: ["META_PAGE_ID"],             // other env vars the plugin may read
 *     createClient: ({ accessToken, environment, fetchImpl, workflowDir }) => client,  // workflowDir: see `run` below
 *     resolveAccessToken?: ({ environment, nodeToken }) => token | null,  // replaces the env lookup
 *     localOnly?: true,                       // no network, no secrets, no node `access_token` (e.g. desktop control)
 *     noCredentials?: true,                   // public API: network but no token, no secrets, no node `access_token`
 *     limits?: { timeout_ms, max_concurrency },
 *     operations: [{ name, title, description, parameters, run }],
 *     resolveToolOperations?: (environment) => operations | undefined,  // tools for this process (default: operations)
 *     toolUserToken?: { credentialEnv?: [...] },  // opt-in per-user tool tokens, see tool-user-token.mjs
 *   }
 * An operation may carry `effects` (a subset of TOOL_EFFECTS, usually set with `withToolEffects`): the manifest
 * lists them on its tool, and hosts that understand them make an agent ask a person before a `send` or `pay` call.
 * `minGraphrtVersion` ("MAJOR.MINOR.PATCH") becomes the manifest's `min_graphrt_version`, the oldest graphrt that
 * loads the plugin; `withToolEffects` raises it to EFFECTS_MIN_GRAPHRT_VERSION, the first graphrt that asks before
 * `send` and `pay` (an older one would let an agent send without asking).
 * Each operation becomes node kind `<name>.<operation>` and tool `<operation>`, except operations with
 * `nodeOnly: true` (e.g. token refresh), which are never offered to an LLM as tools.
 * `run({ client, args, environment, signal, source, toolContext, workflowDir })` returns `{ data, next_cursor? }`; `source` is "node" or "tool".
 * `workflowDir` is the absolute folder of the workflow file a node runs in (graphrt 0.8.0+ sends it), null for tools
 * and older hosts: plugins that read local files resolve a node's relative paths against it. Tool calls get a deadline
 * `signal` (see resolveToolDeadlineMs) because the host cannot cancel a tool call. `toolContext` is the host's per-call
 * `{secrets}` (`tool.call` `context`, e.g. the end user's JWT); it is empty for nodes and on hosts that send none.
 * `resolveToolOperations` lets a plugin offer a different tool set per deployment (e.g. one per-user tool); the host
 * takes the tool list the plugin returns in `initialize`, so the manifest's static list is only the default.
 * `toolUserToken` adds `<PLUGIN>_TOOL_TOKEN_SOURCE`: set to `context`, tool calls use the end user's token from
 * `toolContext.secrets.access_token` (as if it were a node's `access_token`) and never the env credential; `run`
 * then also gets that token as `contextAccessToken`.
 */
import { Plugin, PluginError } from "./graphrt-plugin.mjs";
import { validateArguments } from "./params.mjs";
import { assertNoReservedParameters } from "./reserved-node-keys.mjs";
import { readContextToken, resolveToolTokenMode, rethrowWithoutToken, scrubToken, toolTokenSourceEnv } from "./tool-user-token.mjs";

const NODE_OUTPUTS = [
  { name: "data", type: "any", description: "API result" },
  { name: "next_cursor", type: "string", description: "Cursor for the next page, empty when there is none" },
];
const ACCESS_TOKEN_PROPERTY = {
  type: "string",
  description: "Overrides the plugin's default token for this node (use a secret; needs --trust-plugin)",
};
const DEFAULT_LIMITS = { timeout_ms: 120000, max_concurrency: 8 };
// A tool call must give up before the host's timeout, so its error still reaches the agent.
const TOOL_DEADLINE_MARGIN_MS = 10000;
const MIN_TOOL_DEADLINE_MS = 5000;
const EMPTY_TOOL_CONTEXT = Object.freeze({ secrets: Object.freeze({}) });

/**
 * What a tool call does besides answering, in manifest order (graphrt docs/plugin-manifest.md, `tools[].effects`):
 * `read` reads data, `write` changes data the service keeps, `send` reaches people or the public (a message, an
 * email, a post, a comment, a review reply), `pay` moves money. An agent waits for approval before `send` and `pay`.
 */
export const TOOL_EFFECTS = Object.freeze(["read", "write", "send", "pay"]);

/**
 * The first graphrt release that understands both tool `effects` (Graphrt/graphrt#205) and `min_graphrt_version`
 * (Graphrt/graphrt#210): both shipped in graphrt 0.7.0. graphrt 0.6 and older refuse a manifest with
 * `min_graphrt_version` as an unknown field, which is what keeps a plugin with effects off a host that would run
 * its send tools without asking.
 */
export const EFFECTS_MIN_GRAPHRT_VERSION = "0.7.0";

const GRAPHRT_VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/**
 * Orders two graphrt versions (`MAJOR.MINOR.PATCH`), number by number as graphrt does.
 *
 * @param left - Version (string)
 * @param right - Version (string)
 * @returns Negative when left is older, 0 when equal, positive when newer (number)
 * @throws Error - When either is not `MAJOR.MINOR.PATCH`
 *
 * @example
 * compareGraphrtVersions("1.10.0", "1.2.0"); // > 0
 */
export function compareGraphrtVersions(left, right) {
  const [leftParts, rightParts] = [left, right].map((version) => {
    const match = typeof version === "string" ? GRAPHRT_VERSION_PATTERN.exec(version) : null;
    if (!match) throw new Error(`\`${version}\` is not a graphrt version (MAJOR.MINOR.PATCH, e.g. "1.0.0")`);
    return match.slice(1).map(Number);
  });
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

/**
 * Sets `effects` on every tool operation of a definition from one table, so a plugin classifies its tools in one
 * place. Every tool (an operation without `nodeOnly`) must be listed under at least one effect, so a new tool
 * cannot ship unclassified; an operation listed under several effects gets all of them (e.g. write and send).
 *
 * @param pluginDefinition - Plugin definition (object, see module docs)
 * @param operationNamesByEffect - `{read?, write?, send?, pay?}`, each a list of operation names (object)
 * @returns A copy of the definition whose tool operations carry `effects`, with `minGraphrtVersion` at least
 *   EFFECTS_MIN_GRAPHRT_VERSION (object)
 * @throws Error - On an unknown effect, an unknown or node-only operation name, a name listed twice under one
 *   effect, or a tool listed under no effect
 *
 * @example
 * export const pluginDefinition = withToolEffects(definition, { read: ["get_updates"], send: ["send_message"] });
 */
export function withToolEffects(pluginDefinition, operationNamesByEffect) {
  const operationsByName = new Map(pluginDefinition.operations.map((operation) => [operation.name, operation]));
  const effectsByName = new Map();
  for (const [effect, operationNames] of Object.entries(operationNamesByEffect)) {
    if (!TOOL_EFFECTS.includes(effect)) throw new Error(`${pluginDefinition.name}: unknown tool effect \`${effect}\`; use ${TOOL_EFFECTS.join(", ")}`);
    for (const operationName of operationNames) {
      const operation = operationsByName.get(operationName);
      if (!operation) throw new Error(`${pluginDefinition.name}: effect \`${effect}\` names unknown operation \`${operationName}\``);
      if (operation.nodeOnly) throw new Error(`${pluginDefinition.name}: \`${operationName}\` is node-only, so it is no tool and has no effects`);
      const effects = effectsByName.get(operationName) ?? new Set();
      if (effects.has(effect)) throw new Error(`${pluginDefinition.name}: \`${operationName}\` is listed twice under \`${effect}\``);
      effectsByName.set(operationName, effects.add(effect));
    }
  }
  const unclassified = pluginDefinition.operations.filter((operation) => !operation.nodeOnly && !effectsByName.has(operation.name));
  if (unclassified.length > 0) {
    throw new Error(`${pluginDefinition.name}: tools without effects: ${unclassified.map((operation) => operation.name).join(", ")}`);
  }
  const minGraphrtVersion = pluginDefinition.minGraphrtVersion
    && compareGraphrtVersions(pluginDefinition.minGraphrtVersion, EFFECTS_MIN_GRAPHRT_VERSION) > 0
    ? pluginDefinition.minGraphrtVersion
    : EFFECTS_MIN_GRAPHRT_VERSION;
  return {
    ...pluginDefinition,
    minGraphrtVersion,
    operations: pluginDefinition.operations.map((operation) => {
      const effects = effectsByName.get(operation.name);
      return effects ? { ...operation, effects: TOOL_EFFECTS.filter((effect) => effects.has(effect)) } : operation;
    }),
  };
}

/**
 * Checks an operation's `effects`: absent, or a list of distinct TOOL_EFFECTS values.
 *
 * @param pluginName - Plugin name, for the message (string)
 * @param operation - Operation (object)
 * @returns Nothing
 * @throws Error - When `effects` is not such a list
 */
export function assertToolEffects(pluginName, operation) {
  if (operation.effects === undefined) return;
  const isValid = Array.isArray(operation.effects)
    && operation.effects.every((effect) => TOOL_EFFECTS.includes(effect))
    && new Set(operation.effects).size === operation.effects.length;
  if (!isValid) throw new Error(`${pluginName}: \`${operation.name}\` effects must be distinct values of ${TOOL_EFFECTS.join(", ")}, got ${JSON.stringify(operation.effects)}`);
}

// A tool descriptor: the manifest's (and initialize's) view of an operation. `effects` only when the plugin set it.
function describeTool(pluginName, operation) {
  assertToolEffects(pluginName, operation);
  return {
    name: operation.name,
    description: operation.description,
    parameters: operation.parameters,
    ...(operation.effects?.length ? { effects: operation.effects } : {}),
  };
}

/**
 * Builds node and tool descriptors for every operation.
 *
 * @param pluginDefinition - Plugin definition (object, see module docs)
 * @returns `{nodes, tools}` ready for the manifest (object)
 * @throws Error - When a parameter name is one graphrt takes from nodes (see reserved-node-keys.mjs)
 */
export function buildDescriptors(pluginDefinition) {
  assertNoReservedParameters(pluginDefinition);
  const nodes = pluginDefinition.operations.map((operation) => ({
    kind: `${pluginDefinition.name}.${operation.name}`,
    title: operation.title,
    description: operation.description,
    category: "integration",
    config_schema: {
      ...operation.parameters,
      properties: !offersNodeToken(pluginDefinition)
        ? operation.parameters.properties
        : { ...operation.parameters.properties, access_token: ACCESS_TOKEN_PROPERTY },
    },
    outputs: NODE_OUTPUTS,
  }));
  const tools = pluginDefinition.operations
    .filter((operation) => !operation.nodeOnly)
    .map((operation) => describeTool(pluginDefinition.name, operation));
  return { nodes, tools };
}

/**
 * Builds the full graphrt-plugin.json content.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns Manifest object (object)
 * @throws Error - When `minGraphrtVersion` is not `MAJOR.MINOR.PATCH`
 */
export function buildManifest(pluginDefinition) {
  const { nodes, tools } = buildDescriptors(pluginDefinition);
  if (pluginDefinition.minGraphrtVersion !== undefined) compareGraphrtVersions(pluginDefinition.minGraphrtVersion, pluginDefinition.minGraphrtVersion);
  return {
    name: pluginDefinition.name,
    version: pluginDefinition.version,
    description: pluginDefinition.description,
    ...(pluginDefinition.minGraphrtVersion ? { min_graphrt_version: pluginDefinition.minGraphrtVersion } : {}),
    license: "Apache-2.0",
    runtime: "process",
    command: "node",
    args: ["plugin.mjs"],
    // secrets: true lets a node's `access_token` (from a secret) arrive unmasked once the plugin is trusted.
    // A localOnly plugin talks to no API, so it asks for neither the network nor secrets; a noCredentials plugin
    // calls a public API, so it needs the network but no secrets.
    permissions: {
      network: !pluginDefinition.localOnly,
      secrets: offersNodeToken(pluginDefinition),
      env: listPermittedEnv(pluginDefinition),
    },
    limits: { ...DEFAULT_LIMITS, ...pluginDefinition.limits },
    nodes,
    tools,
  };
}

/**
 * Whether nodes accept an `access_token` override (and the plugin therefore needs plaintext secrets).
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns False for localOnly and noCredentials plugins (boolean)
 */
export function offersNodeToken(pluginDefinition) {
  return !pluginDefinition.localOnly && !pluginDefinition.noCredentials;
}

function listPermittedEnv(pluginDefinition) {
  const aliases = folderEnvAliases(pluginDefinition).map(({ alias }) => alias);
  const envNames = [pluginDefinition.tokenEnv, ...(pluginDefinition.extraEnv ?? []), toolTokenSourceEnv(pluginDefinition), ...aliases].filter(Boolean);
  return [...new Set(envNames)];
}

/**
 * The folders a REST plugin reads (uploads) and writes (downloads), as the environment variables its operations name.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns `{read: string[], write: string[]}` of variable names, sorted (object)
 */
export function folderEnvNames(pluginDefinition) {
  const read = new Set();
  const write = new Set();
  for (const operation of pluginDefinition.restSpec?.operations ?? []) {
    for (const name of [operation.multipart?.fileDirEnv, operation.fileBody?.fileDirEnv]) if (name) read.add(name);
    for (const name of [operation.download?.saveTo?.envDir, operation.response?.binary?.envDir]) if (name) write.add(name);
  }
  return { read: [...read].sort(), write: [...write].sort() };
}

/**
 * The variable that grants a folder to the sandbox of graphrt: `GRAPHRT_PLUGIN_<PLUGIN>__<NAME>`, in the namespace
 * graphrt controls, so that only a person who sets that name on purpose gives the plugin a folder. `<PLUGIN>` is the
 * plugin name in capitals with each `-` as `_`, and the double `_` ends it, so the name of a plugin that begins with
 * another's (`openai` and `openai-audio`) never reaches the other's folder. The plugin reads the variable it always
 * read (`ACME_UPLOAD_DIR`) and `withFolderAliases` fills it from this one.
 *
 * @param pluginName - Plugin name: lower case letters and digits, with single `-` (string)
 * @param envName - The variable the plugin reads, ending in `_DIR` (string)
 * @returns The variable of the grant (string)
 * @throws Error - When the name has a `_` or two `-` in a row (it would not map to one prefix), or the variable does not end in `_DIR`
 *
 * @example
 * folderGrantName("openai-audio", "OPENAI_AUDIO_UPLOAD_DIR"); // "GRAPHRT_PLUGIN_OPENAI_AUDIO__UPLOAD_DIR"
 * folderGrantName("openai", "OPENAI_UPLOAD_DIR"); // "GRAPHRT_PLUGIN_OPENAI__UPLOAD_DIR"
 * folderGrantName("luma-ai", "LUMA_OUTPUT_DIR"); // "GRAPHRT_PLUGIN_LUMA_AI__LUMA_OUTPUT_DIR"
 */
export function folderGrantName(pluginName, envName) {
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(pluginName)) {
    throw new Error(`${pluginName}: a plugin name with a \`_\` or two \`-\` in a row cannot have a folder variable (its name would not map to one prefix)`);
  }
  if (!envName.endsWith("_DIR") || envName.length <= "_DIR".length) throw new Error(`${pluginName}: folder variable ${envName} must end in _DIR`);
  const own = pluginName.toUpperCase().replaceAll("-", "_");
  const what = envName.startsWith(`${own}_`) ? envName.slice(own.length + 1) : envName;
  return `GRAPHRT_PLUGIN_${own}__${what}`;
}

/**
 * Every folder variable of the plugin with the variable of its grant.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns `[{env, alias}]` (object[])
 */
export function folderEnvAliases(pluginDefinition) {
  const { read, write } = folderEnvNames(pluginDefinition);
  return [...new Set([...read, ...write])].map((env) => ({ env, alias: folderGrantName(pluginDefinition.name, env) }));
}

/**
 * The environment with each folder variable filled from its grant when the plugin's own is not set: a person who set
 * `GRAPHRT_PLUGIN_ACME_UPLOAD_DIR` for the sandbox has also said where `ACME_UPLOAD_DIR` points.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @param environment - Environment variables (object)
 * @returns A copy of the environment, or the same object when there is nothing to fill (object)
 */
export function withFolderAliases(pluginDefinition, environment) {
  const missing = folderEnvAliases(pluginDefinition).filter(({ env, alias }) => !environment[env] && environment[alias]);
  if (missing.length === 0) return environment;
  const filled = { ...environment };
  for (const { env, alias } of missing) filled[env] = environment[alias];
  return filled;
}

/**
 * Creates a function that validates arguments, picks the token and runs an operation.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @param environment - Environment variables, usually process.env (object)
 * @param runnerOptions - Optional `{fetchImpl, resolveHostAddresses}` passed to createClient, for tests (object)
 * @returns `(operationName, rawArguments, {source, signal, toolContext, workflowDir}) => Promise<{data, next_cursor}>`
 * @throws PluginError kinds `invalid_input` (unknown operation or bad args), `auth_error` (no token)
 * @throws Error - At creation, when a parameter name is one graphrt takes from nodes (see reserved-node-keys.mjs)
 */
export function createOperationRunner(pluginDefinition, environment, runnerOptions = {}) {
  assertNoReservedParameters(pluginDefinition);
  const operationsByName = new Map(pluginDefinition.operations.map((operation) => [operation.name, operation]));
  const toolTokenMode = pluginDefinition.noCredentials ? undefined : resolveToolTokenMode(pluginDefinition, environment);
  return async (operationName, rawArguments, { source, signal, toolContext, workflowDir } = {}) => {
    const operation = operationsByName.get(operationName);
    if (!operation || (operation.nodeOnly && source === "tool")) {
      throw new PluginError(`Unknown operation \`${operationName}\``, { kind: "invalid_input" });
    }
    const callContext = source === "tool" && toolContext ? toolContext : EMPTY_TOOL_CONTEXT;
    if (toolTokenMode && source === "tool") {
      const contextToken = readContextToken(toolTokenMode, pluginDefinition.name, callContext);
      const callSettings = { environment: toolTokenMode.toolEnvironment, signal, toolContext: callContext, contextToken };
      return runWithContextToken(pluginDefinition, operation, rawArguments, callSettings, runnerOptions);
    }
    const args = validateArguments(operation.parameters, rawArguments);
    const accessToken = pluginDefinition.noCredentials ? undefined : await pickAccessToken(pluginDefinition, environment, rawArguments, source);
    const nodeWorkflowDir = source === "node" ? workflowDir ?? null : null;
    const client = pluginDefinition.createClient({ ...buildClientOptions(accessToken, environment, runnerOptions), workflowDir: nodeWorkflowDir });
    const result = await operation.run({ client, args, environment, signal, source, toolContext: callContext, workflowDir: nodeWorkflowDir });
    return { data: result?.data ?? null, next_cursor: result?.next_cursor ?? null };
  };
}

// Context mode: the end user's token stands in for a node's `access_token`; the env credential is not visible.
async function runWithContextToken(pluginDefinition, operation, rawArguments, callSettings, runnerOptions) {
  const { environment, signal, toolContext, contextToken } = callSettings;
  try {
    const args = validateArguments(operation.parameters, rawArguments);
    const accessToken = pluginDefinition.resolveAccessToken
      ? await pluginDefinition.resolveAccessToken({ environment, nodeToken: contextToken })
      : contextToken;
    const client = pluginDefinition.createClient(buildClientOptions(accessToken, environment, runnerOptions));
    const result = await operation.run({ client, args, environment, signal, source: "tool", toolContext, contextAccessToken: contextToken });
    return scrubToken({ data: result?.data ?? null, next_cursor: result?.next_cursor ?? null }, contextToken);
  } catch (caughtError) {
    rethrowWithoutToken(caughtError, contextToken);
  }
}

// Only test doubles that were given are passed, so a definition's own defaults are never overwritten with undefined.
function buildClientOptions(accessToken, environment, runnerOptions) {
  const clientOptions = { accessToken, environment, fetchImpl: runnerOptions.fetchImpl };
  if (runnerOptions.resolveHostAddresses) clientOptions.resolveHostAddresses = runnerOptions.resolveHostAddresses;
  return clientOptions;
}

/**
 * Registers every operation on a graphrt Plugin and starts the protocol loop.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @param environment - Environment variables (object, default process.env)
 * @param streams - `{input, output}` for Plugin.run, for tests (object, default stdin/stdout)
 * @returns Promise that resolves when the host shuts the plugin down
 */
export function startPlugin(pluginDefinition, hostEnvironment = process.env, streams = undefined) {
  const environment = withFolderAliases(pluginDefinition, hostEnvironment);
  const runOperation = createOperationRunner(pluginDefinition, environment);
  const toolDeadlineMs = resolveToolDeadlineMs(pluginDefinition);
  const plugin = new Plugin(pluginDefinition.name);
  for (const operation of pluginDefinition.operations) {
    plugin.node(`${pluginDefinition.name}.${operation.name}`, async (ctx, req) => ({
      outputs: await runOperation(operation.name, req.config, { source: "node", signal: ctx.signal, workflowDir: req.workflowDir }),
    }));
  }
  const toolOperations = pluginDefinition.resolveToolOperations?.(environment);
  const runToolOperation = toolOperations ? createOperationRunner({ ...pluginDefinition, operations: toolOperations }, environment) : runOperation;
  for (const operation of toolOperations ?? pluginDefinition.operations) {
    if (operation.nodeOnly) continue;
    plugin.tool(describeTool(pluginDefinition.name, operation), createToolHandler(runToolOperation, operation.name, toolDeadlineMs));
  }
  return plugin.run(streams);
}

/**
 * How long a tool call may run: the definition's `limits.timeout_ms` (default 120000) minus 10 s, at least 5 s.
 * The protocol has no tool cancel message, so this deadline is the only way to stop a tool call's work.
 *
 * @param pluginDefinition - Plugin definition (object)
 * @returns Deadline in milliseconds (number)
 *
 * @example
 * resolveToolDeadlineMs({ limits: { timeout_ms: 60000 } }); // 50000
 */
export function resolveToolDeadlineMs(pluginDefinition) {
  const { timeout_ms: timeoutMs } = { ...DEFAULT_LIMITS, ...pluginDefinition.limits };
  return Math.max(MIN_TOOL_DEADLINE_MS, timeoutMs - TOOL_DEADLINE_MARGIN_MS);
}

/**
 * Builds the tool handler for one operation: runs it with an `AbortSignal.timeout(deadlineMs)` signal.
 *
 * @param runOperation - Function from createOperationRunner (function)
 * @param operationName - Operation to run (string)
 * @param deadlineMs - Deadline for each call, from resolveToolDeadlineMs (number)
 * @returns `async (toolArguments, toolContext) => {text, data}`; toolContext is the SDK's per-call `{secrets}`
 *   (absent on older SDKs) (function)
 */
export function createToolHandler(runOperation, operationName, deadlineMs) {
  return async (toolArguments, toolContext) => {
    const output = await runOperation(operationName, toolArguments, { source: "tool", signal: AbortSignal.timeout(deadlineMs), toolContext });
    return { text: JSON.stringify(output), data: output };
  };
}

// Tools never accept a token from arguments: an LLM must not be able to choose credentials.
async function pickAccessToken(pluginDefinition, environment, rawArguments, source) {
  const rawNodeToken = source === "node" ? rawArguments?.access_token : undefined;
  const nodeToken = typeof rawNodeToken === "string" && rawNodeToken.trim() ? rawNodeToken.trim() : undefined;
  if (nodeToken && /^\*+$/.test(nodeToken)) {
    throw new PluginError(
      `The node's access_token arrived masked; trust the plugin so secrets are passed through: --trust-plugin ${pluginDefinition.name}`,
      { kind: "auth_error" },
    );
  }
  if (pluginDefinition.resolveAccessToken) return await pluginDefinition.resolveAccessToken({ environment, nodeToken });
  const accessToken = nodeToken || environment?.[pluginDefinition.tokenEnv];
  if (!accessToken) {
    throw new PluginError(
      `No access token: set the ${pluginDefinition.tokenEnv} environment variable (and allow it in permissions.env) or pass \`access_token\` on the node`,
      { kind: "auth_error" },
    );
  }
  return accessToken;
}
