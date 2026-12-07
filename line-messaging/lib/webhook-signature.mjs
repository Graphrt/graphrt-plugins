/**
 * Verifies the `X-Line-Signature` header of a LINE webhook delivery
 * (https://developers.line.biz/en/reference/messaging-api/#signature-validation): the header is the base64 of the
 * HMAC-SHA256 of the raw request body, keyed with the channel secret. Anyone who knows the webhook URL can post
 * fake events (and a forged `replyToken` or user id), so a workflow that reacts to events checks this first.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { PluginError } from "./shared/graphrt-plugin.mjs";

export const CHANNEL_SECRET_ENV = "LINE_CHANNEL_SECRET";

/**
 * Computes the signature LINE sends for a body.
 *
 * @param channelSecret - Channel secret from the LINE Developers Console (string)
 * @param rawBody - Request body exactly as received, before any JSON parsing (string)
 * @returns Base64 signature (string)
 */
export function signLineBody(channelSecret, rawBody) {
  return createHmac("sha256", channelSecret).update(rawBody, "utf8").digest("base64");
}

/**
 * Whether a signature header matches the body (constant time compare).
 *
 * @param channelSecret - Channel secret (string)
 * @param rawBody - Raw request body (string)
 * @param signature - `X-Line-Signature` header value (string)
 * @returns True when it matches (boolean)
 */
export function isValidLineSignature(channelSecret, rawBody, signature) {
  const expected = Buffer.from(signLineBody(channelSecret, rawBody));
  const received = Buffer.from(String(signature).trim());
  return expected.length === received.length && timingSafeEqual(expected, received);
}

/**
 * Builds the node only `verify_webhook_signature` operation. It sends nothing to LINE and never echoes the secret.
 * A wrong signature is an error, not `valid: false`, so a workflow that forgets to branch stops instead of
 * acting on a forged event.
 *
 * @returns Operation `{name, title, description, nodeOnly, parameters, run}` (object)
 */
export function createVerifyWebhookSignatureOperation() {
  return {
    name: "verify_webhook_signature",
    title: "Verify webhook signature",
    description: `Check that a webhook delivery really comes from LINE: pass the raw request body and the X-Line-Signature header; fails with permission_denied when they do not match. Needs ${CHANNEL_SECRET_ENV} (Channel secret, Basic settings tab of the channel). Sends nothing to LINE`,
    nodeOnly: true,
    parameters: {
      type: "object",
      properties: {
        body: { type: "string", minLength: 1, description: "The request body exactly as received (raw text, not re-serialized JSON)" },
        signature: { type: "string", minLength: 1, description: "Value of the X-Line-Signature header" },
      },
      required: ["body", "signature"],
    },
    run: async ({ args, environment }) => {
      const channelSecret = environment?.[CHANNEL_SECRET_ENV];
      if (!channelSecret) {
        throw new PluginError(`Set ${CHANNEL_SECRET_ENV} to the channel secret (LINE Developers Console, Basic settings) to verify webhooks`, { kind: "auth_error" });
      }
      if (typeof args.body !== "string" || typeof args.signature !== "string" || args.body === "" || args.signature.trim() === "") {
        throw new PluginError("`body` (raw request body) and `signature` (X-Line-Signature header) must be non-empty text", { kind: "invalid_input" });
      }
      if (!isValidLineSignature(channelSecret, args.body, args.signature)) {
        throw new PluginError("The webhook signature does not match: this request did not come from LINE (or the body was changed); ignore it", { kind: "permission_denied" });
      }
      return { data: { valid: true }, next_cursor: null };
    },
  };
}
