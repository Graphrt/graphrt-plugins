/**
 * Checks for sending signature requests: every signer and cc address is validated, and the recipients of tool calls are
 * checked against DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST (lib/recipient-policy.mjs). Without the send opt-in an agent is
 * told so first (the operation itself refuses) before any recipient or file is looked at.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { readFileInput } from "./shared/rest-files.mjs";
import { assertRecipientsAllowed, normalizeAddresses } from "./recipient-policy.mjs";

export const SEND_OPT_IN_ENV = "DROPBOX_SIGN_TOOL_ALLOW_SEND";
export const CANCEL_OPT_IN_ENV = "DROPBOX_SIGN_TOOL_ALLOW_CANCEL";
export const RECIPIENT_ALLOWLIST_ENV = "DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST";
export const UPLOAD_DIR_ENV = "DROPBOX_SIGN_UPLOAD_DIR";
export const MAX_SIGNERS = 50;
export const SEND_CHECK_HINT = "list_signature_requests with query set to the title or the signer's email (Dropbox Sign has no idempotency key, so the request is not repeated automatically)";
const ALLOWED_SIGNER_KEYS = ["name", "email_address", "order", "role"];

const failInput = (message) => {
  throw new PluginError(message, { kind: "invalid_input" });
};

/**
 * Validates signers: a name and a plain email address each (and a role for templates). Only the listed fields are
 * kept, so a signer cannot carry a PIN, a phone number or anything else.
 *
 * @param signers - `[{name, email_address, order?, role?}]` (object[])
 * @param options - `{requireRole}` (object)
 * @returns Clean signers (object[])
 * @throws PluginError kind `invalid_input` - A signer is incomplete, has a bad email, or has an unknown field
 */
export function normalizeSigners(signers, { requireRole }) {
  if (!Array.isArray(signers) || signers.length === 0) failInput("`signers` needs at least one person");
  if (signers.length > MAX_SIGNERS) failInput(`\`signers\` can have at most ${MAX_SIGNERS} people`);
  return signers.map((signer, index) => {
    const label = `signers[${index}]`;
    if (typeof signer !== "object" || signer === null || Array.isArray(signer)) failInput(`\`${label}\` must be an object with name and email_address${requireRole ? " and role" : ""}`);
    const unknown = Object.keys(signer).filter((key) => !ALLOWED_SIGNER_KEYS.includes(key));
    if (unknown.length > 0) failInput(`\`${label}\` has unknown field ${unknown.map((key) => `\`${key}\``).join(", ")}; use ${ALLOWED_SIGNER_KEYS.join(", ")}`);
    const [emailAddress] = normalizeAddresses([signer.email_address], `${label}.email_address`);
    if (typeof signer.name !== "string" || signer.name.trim() === "") failInput(`\`${label}.name\` is required: the name of the person who signs`);
    if (requireRole && (typeof signer.role !== "string" || signer.role.trim() === "")) failInput(`\`${label}.role\` is required: the signer role of the template (see get_template)`);
    return { ...signer, name: signer.name.trim(), email_address: emailAddress };
  });
}

const needsOptIn = ({ source, environment }) => source === "tool" && environment?.[SEND_OPT_IN_ENV] !== "1";

const MAX_FILE_BYTES = 25 * 1024 * 1024;

/** Builds the multipart form of `POST /signature_request/send`; Dropbox Sign wants `files[0]` and `signers[0][name]`. */
function buildSendForm({ args, file, signers }) {
  const form = new FormData();
  form.append("files[0]", new Blob([file.bytes], { type: file.contentType }), file.fileName);
  signers.forEach((signer, index) => {
    form.append(`signers[${index}][name]`, signer.name);
    form.append(`signers[${index}][email_address]`, signer.email_address);
    if (signer.order !== undefined) form.append(`signers[${index}][order]`, String(signer.order));
  });
  for (const [fieldName, argName] of [["title", "request_title"], ["subject", "subject"], ["message", "message"]]) {
    if (args[argName] !== undefined) form.append(fieldName, String(args[argName]));
  }
  if (args.use_text_tags !== undefined) form.append("use_text_tags", String(args.use_text_tags));
  form.append("test_mode", String(args.test_mode === true));
  return form;
}

/**
 * Wraps `send_for_signature`. The declarative layer cannot name multipart fields `files[0]`, so this operation reads the
 * file itself (same checks as the layer: DROPBOX_SIGN_UPLOAD_DIR only, realpath, regular file, size cap, https URLs
 * through the public-host fetch) and sends the form through the plugin's client (same credential, redaction and
 * "outcome unknown" handling as every other write).
 */
export function wrapSendFromFiles(operation) {
  return {
    ...operation,
    run: async (context) => {
      if (needsOptIn(context)) return operation.run(context);
      const signers = normalizeSigners(context.args.signers, { requireRole: false });
      assertRecipientsAllowed(context, signers.map((signer) => signer.email_address), RECIPIENT_ALLOWLIST_ENV);
      const file = await readFileInput(String(context.args.file_path), { paramName: "file_path", fileDirEnv: UPLOAD_DIR_ENV, environment: context.environment, maxBytes: MAX_FILE_BYTES, fetchImpl: context.client.fetchImpl, resolveHostAddresses: context.client.resolveHostAddresses, signal: context.signal });
      const form = buildSendForm({ args: context.args, file, signers });
      try {
        const response = await context.client.requestWithHeaders({ method: "POST", path: "/signature_request/send", body: form, signal: context.signal, redactResponse: true, idempotent: false, timeoutMs: 100000 });
        return { data: response.body?.signature_request ?? response.body, next_cursor: null };
      } catch (requestError) {
        if (requestError instanceof PluginError && requestError.message.includes("outcome unknown")) {
          throw new PluginError(`${requestError.message}. To check: ${SEND_CHECK_HINT}`, { kind: requestError.kind, retryable: false });
        }
        throw requestError;
      }
    },
  };
}

/** Wraps `send_with_template`. */
export function wrapSendWithTemplate(operation) {
  return {
    ...operation,
    run: (context) => {
      if (needsOptIn(context)) return operation.run(context);
      const signers = normalizeSigners(context.args.signers, { requireRole: true });
      const copies = normalizeCcs(context.args.ccs);
      assertRecipientsAllowed(context, [...signers.map((signer) => signer.email_address), ...copies.map((cc) => cc.email_address)], RECIPIENT_ALLOWLIST_ENV);
      return operation.run({ ...context, args: { ...context.args, signers, ...(context.args.ccs ? { ccs: copies } : {}) } });
    },
  };
}

function normalizeCcs(ccs) {
  return (ccs ?? []).map((cc, index) => {
    if (typeof cc !== "object" || cc === null || typeof cc.role !== "string" || cc.role.trim() === "") failInput(`\`ccs[${index}]\` must be an object with role (the cc role of the template) and email_address`);
    const [emailAddress] = normalizeAddresses([cc.email_address], `ccs[${index}].email_address`);
    return { role: cc.role.trim(), email_address: emailAddress };
  });
}
