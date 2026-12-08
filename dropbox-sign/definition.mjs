/**
 * dropbox-sign plugin definition: the Dropbox Sign API v3 (https://developers.hellosign.com/api/reference/; OpenAPI
 * description in github.com/hellosign/hellosign-openapi): send a file or a template for signature, list requests, check
 * status, download signed documents and cancel. Built with the declarative REST layer (docs/declarative-plugins.md).
 *
 * Auth: an API key (DROPBOX_SIGN_API_KEY, sent as Basic with the key as user name), or an OAuth access token
 * (DROPBOX_SIGN_ACCESS_TOKEN, or a node's `access_token`) sent as a bearer token.
 *
 * Agent policy: reads are tools. Sending needs DROPBOX_SIGN_TOOL_ALLOW_SEND=1 and approved recipients
 * (DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST, `*` allows any); cancelling needs DROPBOX_SIGN_TOOL_ALLOW_CANCEL=1. Files to send
 * come only from DROPBOX_SIGN_UPLOAD_DIR; signed documents are saved only into DROPBOX_SIGN_DOWNLOAD_DIR. Signers carry
 * no PIN or phone number, and nothing is removed or deleted.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";
import { CANCEL_OPT_IN_ENV, RECIPIENT_ALLOWLIST_ENV, SEND_CHECK_HINT, SEND_OPT_IN_ENV, UPLOAD_DIR_ENV, wrapSendFromFiles, wrapSendWithTemplate } from "./lib/signature-send.mjs";

const DOWNLOAD_DIR_ENV = "DROPBOX_SIGN_DOWNLOAD_DIR";

function authorize({ headers, credential, environment }) {
  if (credential) {
    headers.authorization = `Bearer ${credential}`;
    return [credential];
  }
  const apiKey = (environment?.DROPBOX_SIGN_API_KEY ?? "").trim();
  if (apiKey) {
    const encoded = Buffer.from(`${apiKey}:`).toString("base64");
    headers.authorization = `Basic ${encoded}`;
    return [apiKey, encoded];
  }
  const accessToken = (environment?.DROPBOX_SIGN_ACCESS_TOKEN ?? "").trim();
  if (accessToken) {
    headers.authorization = `Bearer ${accessToken}`;
    return [accessToken];
  }
  throw new PluginError("No credential: set DROPBOX_SIGN_API_KEY (Dropbox Sign > Settings > API), or DROPBOX_SIGN_ACCESS_TOKEN for an OAuth app", { kind: "auth_error" });
}

const requestId = { in: "path", type: "string", required: true, description: "Signature request id (from list_signature_requests)" };
const listPage = (dataPath) => ({ dataPath, pagePagination: { pageParam: "page", sizeParam: "page_size", firstPage: 1, totalPagesPath: "list_info.num_pages" }, maxLimit: 100, defaultLimit: 20 });
const testMode = { in: "body", type: "boolean", default: false, wireName: "test_mode", description: "true: a test, not legally binding and free of charge (always use true on a free account); false: a real signature request" };
const textFields = {
  request_title: { in: "body", type: "string", wireName: "title", description: "Title of the request (shown in Dropbox Sign)" },
  subject: { in: "body", type: "string", description: "Subject of the email the signers receive" },
  message: { in: "body", type: "string", description: "Message in the email the signers receive" },
};
const signerExample = '[{"name": "Ada Lovelace", "email_address": "ada@example.com"}]';
const send = { write: "unsafe", toolPolicy: `optIn:${SEND_OPT_IN_ENV}`, checkHint: SEND_CHECK_HINT };

const operations = [
  { name: "get_account", title: "Who am I", description: "The Dropbox Sign account of this credential: email, remaining API signature requests and plan", path: "/account", response: { dataPath: "account" } },
  {
    name: "list_signature_requests",
    title: "List signature requests",
    description: "Documents sent for signature with their status (complete, declined, waiting) and signers, newest first, 20 per page (up to 100)",
    path: "/signature_request/list",
    params: { query: { in: "query", type: "string", description: 'Search text or fields, e.g. "to_email_address:ada@example.com" or "complete:true" or a title' } },
    response: listPage("signature_requests"),
  },
  { name: "get_signature_request", title: "Signature request status", description: "One request with each signer's status (awaiting signature, signed, declined) and the dates", path: "/signature_request/{signature_request_id}", params: { signature_request_id: requestId }, response: { dataPath: "signature_request" } },
  {
    name: "download_files",
    title: "Download the signed document",
    description: `Save the documents of a request as a PDF (all in one) or a zip in ${DOWNLOAD_DIR_ENV}; the request must be complete to hold the signed version`,
    path: "/signature_request/files/{signature_request_id}",
    params: { signature_request_id: requestId, file_type: { in: "query", type: "string", enum: ["pdf", "zip"], description: "pdf (default): one merged file; zip: one file per document" } },
    constants: { headers: { accept: "application/pdf, application/zip, application/octet-stream" } },
    response: { binary: { envDir: DOWNLOAD_DIR_ENV, maxBytes: 100 * 1024 * 1024 } },
  },
  { name: "list_templates", title: "List templates", description: "Your reusable templates with their ids and signer roles, 20 per page (up to 100)", path: "/template/list", params: { query: { in: "query", type: "string", description: "Search text or fields" } }, response: listPage("templates") },
  { name: "get_template", title: "Get template", description: "One template with its signer roles (role names for send_with_template) and documents", path: "/template/{template_id}", params: { template_id: { in: "path", type: "string", required: true, description: "Template id" } }, response: { dataPath: "template" } },
  {
    name: "send_for_signature",
    title: "Send a file for signature",
    description: `Send a file from ${UPLOAD_DIR_ENV} to signers (in order, or all at once); Dropbox Sign emails them. Signers sign where the document has text tags or form fields, otherwise they add their signature on a page of their choice`,
    method: "POST",
    path: "/signature_request/send",
    ...send,
    params: {
      file_path: { in: "body", type: "string", required: true, minLength: 1, description: `Absolute path of the file to sign, inside ${UPLOAD_DIR_ENV} (pdf, docx, xlsx, pptx, png, jpg ...); to sign several documents, merge them first (pdf-tools)` },
      signers: { in: "body", type: "array", items: { type: "object" }, required: true, maxItems: 50, description: `Signers: ${signerExample}; add "order": 0, 1, ... to make them sign one after the other` },
      ...textFields,
      use_text_tags: { in: "body", type: "boolean", description: "true: the document holds Dropbox Sign text tags such as [sig|req|signer1]" },
      test_mode: testMode,
    },
    response: { dataPath: "signature_request" },
  },
  {
    name: "send_with_template",
    title: "Send a template for signature",
    description: "Send a template to the people who fill its signer roles; Dropbox Sign emails them",
    method: "POST",
    path: "/signature_request/send_with_template",
    ...send,
    params: {
      template_ids: { in: "body", type: "array", items: { type: "string" }, required: true, maxItems: 10, description: "Template id(s) from list_templates" },
      signers: { in: "body", type: "array", items: { type: "object" }, required: true, maxItems: 50, description: 'Who fills each role: [{"role": "Client", "name": "Ada Lovelace", "email_address": "ada@example.com"}]' },
      ccs: { in: "body", type: "array", items: { type: "object" }, maxItems: 20, description: 'Copy recipients per cc role: [{"role": "Manager", "email_address": "boss@example.com"}]' },
      ...textFields,
      test_mode: testMode,
    },
    response: { dataPath: "signature_request" },
  },
  {
    name: "cancel_signature_request",
    title: "Cancel a signature request",
    description: "Cancel a request that is not complete yet; the signers are told it was cancelled and can no longer sign. This cannot be undone",
    method: "POST",
    path: "/signature_request/cancel/{signature_request_id}",
    write: "unsafe",
    toolPolicy: `optIn:${CANCEL_OPT_IN_ENV}`,
    checkHint: "get_signature_request and look at whether it is still awaiting signature",
    params: { signature_request_id: requestId },
  },
];

export const restDefinition = defineRestPlugin({
  name: "dropbox-sign",
  version: "1.0.0-beta.1",
  description: "Dropbox Sign (HelloSign) e-signature: send a file or a template for signature, list requests and templates, check status, download signed documents and cancel; sending and cancelling need opt-ins for agents, and recipients must be approved",
  apiName: "Dropbox Sign API",
  baseUrl: "https://api.hellosign.com/v3",
  extraEnv: ["DROPBOX_SIGN_API_KEY", "DROPBOX_SIGN_ACCESS_TOKEN", UPLOAD_DIR_ENV, DOWNLOAD_DIR_ENV, SEND_OPT_IN_ENV, CANCEL_OPT_IN_ENV, RECIPIENT_ALLOWLIST_ENV],
  auth: { type: "custom", authorize },
  defaultHeaders: { accept: "application/json" },
  // Errors: {"error": {"error_msg": "...", "error_name": "unauthorized", "error_path": "..."}}
  errors: {
    messagePath: ["error.error_msg", "message"],
    codePath: "error.error_name",
    kindByCode: { unauthorized: "auth_error", forbidden: "permission_denied", not_found: "not_found", bad_request: "invalid_input", invalid_recipient: "invalid_input", unprocessable_entity: "invalid_input", exceeded_rate: "rate_limited", payment_required: "permission_denied" },
  },
  // Only the listed operations: other endpoints send reminders, create embedded signing links and remove requests.
  apiRequest: false,
  limits: { timeout_ms: 120000, max_concurrency: 4 },
  operations,
});

const wrappers = { send_for_signature: wrapSendFromFiles, send_with_template: wrapSendWithTemplate };
const wrapped = { ...restDefinition, operations: restDefinition.operations.map((operation) => wrappers[operation.name]?.(operation) ?? operation) };
export const pluginDefinition = withToolEffects(wrapped, {
  read: ["get_account", "list_signature_requests", "get_signature_request", "download_files", "list_templates", "get_template"],
  write: ["send_for_signature", "send_with_template", "cancel_signature_request"],
  send: ["send_for_signature", "send_with_template", "cancel_signature_request"],
});
