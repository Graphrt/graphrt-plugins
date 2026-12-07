/**
 * collab-webhooks plugin definition: posts the events of a Graphrt collaboration workspace (a project changed, a
 * version was saved, someone joined) to a webhook, signed with HMAC-SHA256.
 *
 * It is a plugin service (`services` in the manifest): a collaboration server (`graphrt collab`) calls the
 * `deliver` tool for each event of a workspace whose owner enabled the service, with the workspace secrets the
 * owner granted (`WEBHOOK_URL`, `WEBHOOK_SECRET`) in the tool call's context. In a workflow it is a plain node
 * that posts to `COLLAB_WEBHOOK_URL`.
 *
 * Slack and Microsoft Teams incoming webhooks read the `text` field; any other endpoint gets the whole event and
 * checks `X-Graphrt-Signature` (`sha256=<hex HMAC of the body>`).
 */
import { createHmac, randomUUID } from "node:crypto";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { postPublicHttps, resolveWithDns } from "./lib/shared/public-https-fetch.mjs";

const URL_VARIABLE = "COLLAB_WEBHOOK_URL";
const SECRET_VARIABLE = "COLLAB_WEBHOOK_SECRET";
const DELIVERY_TIMEOUT_MS = 15000;
const MAX_TEXT_CHARS = 300;
/** Largest body posted: Slack and Teams refuse far less, and an event is only names, ids and who. */
const MAX_BODY_BYTES = 64 * 1024;
/** Transport errors that happen before anything is sent, so a retry cannot post twice. */
const NOT_SENT_ERROR_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "ECONNREFUSED"]);

const EVENT_TEXT = {
  "project.changed": (event) => `${who(event)} changed ${quoted(event.project?.name ?? "a project")} in ${quoted(event.workspace?.name)}`,
  "version.saved": (event) => {
    const label = event.details?.label ? ` ${quoted(event.details.label)}` : "";
    return `${who(event)} saved version ${event.details?.version ?? ""}${label} of ${quoted(event.project?.name ?? "a project")} in ${quoted(event.workspace?.name)}`;
  },
  "member.joined": (event) => `${event.details?.account?.name ?? "Someone"} joined ${quoted(event.workspace?.name)} (${event.details?.role ?? "member"})`,
};

function who(event) {
  return event.details?.by_name ?? event.details?.by ?? "Someone";
}

function quoted(text) {
  return `“${String(text ?? "").slice(0, 120)}”`;
}

/**
 * The one line summary of an event, as chat webhooks show it.
 *
 * @param event - `{event, workspace, project, details}` (object)
 * @returns Text, at most 300 characters (string)
 */
export function describeEvent(event) {
  const describe = EVENT_TEXT[event.event];
  const text = describe ? describe(event) : `Test message from Graphrt for ${quoted(event.workspace?.name)}`;
  return text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS - 1)}…` : text;
}

/**
 * `sha256=<hex>` of the body with the secret, the value of `X-Graphrt-Signature`.
 *
 * @param secret - Shared secret (string)
 * @param body - Exact request body (string)
 * @returns Signature header value (string)
 */
export function signBody(secret, body) {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

const objectParameter = (description) => ({ type: "object", description });

const deliver = {
  name: "deliver",
  title: "Send a workspace event to a webhook",
  description:
    "Post one collaboration workspace event (project.changed, version.saved, member.joined) to the webhook, signed with HMAC-SHA256. Without an event it sends a test message.",
  parameters: {
    type: "object",
    properties: {
      event: { type: "string", enum: ["project.changed", "version.saved", "member.joined"], description: "The event (none: a test message)" },
      workspace: objectParameter("The workspace: {id, name}"),
      project: objectParameter("The project: {id, name}"),
      details: objectParameter("What happened (who, version, role)"),
      at_ms: { type: "integer", minimum: 0, description: "When it happened, Unix milliseconds" },
      call: objectParameter("Set when a member calls the service directly (a test)"),
      caller: objectParameter("Who called the service: {id, name, role}"),
    },
    required: [],
  },
  run: async ({ client, args, toolContext, signal }) => {
    const secrets = toolContext?.secrets ?? {};
    const webhookUrl = secrets.WEBHOOK_URL || client.defaultUrl;
    if (!webhookUrl) {
      throw new PluginError(`No webhook address: grant the WEBHOOK_URL secret to the service, or set ${URL_VARIABLE}`, { kind: "auth_error" });
    }
    const signingSecret = secrets.WEBHOOK_SECRET || client.defaultSecret;
    const event = {
      type: args.event ?? "test",
      event: args.event ?? "test",
      workspace: pick(args.workspace, ["id", "name"]),
      project: pick(args.project, ["id", "name"]),
      details: args.details ?? {},
      caller: args.caller ? pick(args.caller, ["id", "name", "role"]) : undefined,
      at_ms: args.at_ms ?? Date.now(),
      // One id per post: a receiver that is retried or replayed can drop what it already handled.
      delivery_id: randomUUID(),
    };
    const payload = { text: describeEvent({ ...args, details: { ...args.details, by_name: args.caller?.name } }), graphrt: event };
    const body = JSON.stringify(payload);
    if (Buffer.byteLength(body) > MAX_BODY_BYTES) {
      throw new PluginError(`The event is too large to send (over ${MAX_BODY_BYTES / 1024} KB): send fewer details`, { kind: "invalid_input" });
    }
    const headers = { "content-type": "application/json", "user-agent": "graphrt-collab-webhooks/0.1", "x-graphrt-delivery": event.delivery_id };
    if (signingSecret) headers["x-graphrt-signature"] = signBody(signingSecret, body);
    const timeout = AbortSignal.timeout(DELIVERY_TIMEOUT_MS);
    const response = await postPublicHttps(webhookUrl, {
      body,
      headers,
      fetchImpl: client.fetchImpl,
      resolveHostAddresses: client.resolveHostAddresses,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      label: "webhook",
    }).catch((caught) => {
      // The address is a secret of the workspace: never repeat it, nor its host.
      if (caught instanceof PluginError) throw new PluginError(hideAddress(caught.message, webhookUrl), { kind: caught.kind ?? "invalid_input" });
      const reason = hideAddress(String(caught?.cause?.message ?? caught?.message ?? caught), webhookUrl);
      // A timeout or a dropped connection may come after the receiver got the post: only retry when nothing was sent.
      const retryable = NOT_SENT_ERROR_CODES.has(caught?.cause?.code);
      throw new PluginError(`The webhook could not be reached: ${reason}`, { kind: "network_error", retryable });
    });
    await response.body?.cancel?.().catch(() => {});
    if (response.status === 429) {
      const retryAfterSeconds = Number(response.headers?.get?.("retry-after"));
      const retryAfterMs = Number.isFinite(retryAfterSeconds) && retryAfterSeconds > 0 ? Math.min(retryAfterSeconds, 300) * 1000 : undefined;
      throw new PluginError("The webhook is receiving too many posts right now (HTTP 429); try again shortly", { kind: "rate_limited", retryable: true, retryAfterMs });
    }
    if (response.status < 200 || response.status >= 300) {
      throw new PluginError(`The webhook answered HTTP ${response.status}`, { kind: "api_error", retryable: response.status >= 500 });
    }
    return { data: { delivered: true, status: response.status, event: event.event, signed: Boolean(signingSecret) } };
  },
};

function hideAddress(message, webhookUrl) {
  let hidden = message.replaceAll(webhookUrl, "(the webhook address)");
  try {
    const { host, hostname } = new URL(webhookUrl);
    hidden = hidden.replaceAll(host, "(the webhook host)").replaceAll(hostname, "(the webhook host)");
  } catch {
    // Not a parseable address: the plain replacement above is all there is to hide.
  }
  return hidden;
}

function pick(value, keys) {
  if (!value || typeof value !== "object") return undefined;
  return Object.fromEntries(keys.filter((key) => value[key] !== undefined).map((key) => [key, value[key]]));
}

const basePluginDefinition = {
  name: "collab-webhooks",
  version: "1.0.0-beta.1",
  description: "Posts the events of a Graphrt collaboration workspace (a project changed, a version saved, someone joined) to a webhook such as Slack or Teams, signed with HMAC-SHA256",
  tokenEnv: URL_VARIABLE,
  extraEnv: [SECRET_VARIABLE],
  // The webhook address is optional here: a collaboration server sends it per workspace as a secret.
  resolveAccessToken: ({ environment, nodeToken }) => nodeToken || environment?.[URL_VARIABLE] || null,
  limits: { timeout_ms: 30000, max_concurrency: 4 },
  createClient: ({ accessToken, environment, fetchImpl, resolveHostAddresses }) => ({
    defaultUrl: accessToken || null,
    defaultSecret: environment?.[SECRET_VARIABLE] || null,
    fetchImpl: fetchImpl ?? globalThis.fetch,
    resolveHostAddresses: resolveHostAddresses ?? resolveWithDns,
  }),
  operations: [deliver],
  services: [
    {
      id: "webhook",
      title: "Send changes to a webhook",
      description: "Posts to the team's webhook when a project changes, a version is saved or someone joins the workspace. Grant WEBHOOK_URL, and WEBHOOK_SECRET to sign the posts.",
      tool: "deliver",
      access: "owner",
      events: ["project.changed", "version.saved", "member.joined"],
      secrets: ["WEBHOOK_URL", "WEBHOOK_SECRET"],
      reads_projects: false,
    },
  ],
};

// Posting to a team channel is a send: a graphrt host asks a person before an agent runs it.
export const pluginDefinition = withToolEffects(basePluginDefinition, { send: ["deliver"] });
