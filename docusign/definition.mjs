/**
 * docusign plugin definition: the DocuSign eSignature REST API v2.1
 * (https://developers.docusign.com/docs/esign-rest-api/reference/; OpenAPI description in
 * github.com/docusign/OpenAPI-Specifications): send documents or templates for signature, follow the status, list
 * envelopes and templates, download signed documents and void an envelope. Built with the declarative REST layer
 * (docs/declarative-plugins.md).
 *
 * Auth (lib/jwt-token.mjs): an access token (DOCUSIGN_ACCESS_TOKEN, or a node's `access_token`), or JWT Grant from
 * DOCUSIGN_INTEGRATION_KEY, DOCUSIGN_USER_ID and DOCUSIGN_PRIVATE_KEY. The API host and account come from
 * DOCUSIGN_BASE_URI (`base_uri` of the user info; the sandbox is https://demo.docusign.net) and DOCUSIGN_ACCOUNT_ID.
 *
 * Agent policy: reads are tools. Sending needs DOCUSIGN_TOOL_ALLOW_SEND=1 and approved recipients
 * (DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST, `*` allows any); voiding needs DOCUSIGN_TOOL_ALLOW_VOID=1. Files to send come only
 * from DOCUSIGN_UPLOAD_DIR; signed documents are saved only into DOCUSIGN_DOWNLOAD_DIR. Nothing is deleted.
 */
import { defineRestPlugin } from "./lib/shared/rest-plugin.mjs";
import { withToolEffects } from "./lib/shared/operations.mjs";
import { PluginError } from "./lib/shared/graphrt-plugin.mjs";
import { authHostFor, getJwtAccessToken, readPrivateKey } from "./lib/jwt-token.mjs";
import { RECIPIENT_ALLOWLIST_ENV, SEND_OPT_IN_ENV, UPLOAD_DIR_ENV, VOID_OPT_IN_ENV, wrapSendFromFile, wrapSendFromTemplate } from "./lib/envelope-send.mjs";

const DOWNLOAD_DIR_ENV = "DOCUSIGN_DOWNLOAD_DIR";
const API_HOST_PATTERN = /^[a-z0-9-]+(\.[a-z0-9-]+)*\.docusign\.(net|com)$/;

/** `<base uri>/restapi/v2.1/accounts/<account id>`; the host must be a DocuSign host so the token cannot leave DocuSign. */
export function resolveBaseUrl(environment) {
  let baseUri;
  try {
    baseUri = new URL((environment.DOCUSIGN_BASE_URI ?? "").trim());
  } catch {
    throw new Error("Set DOCUSIGN_BASE_URI to your DocuSign API address, e.g. https://demo.docusign.net for the developer sandbox or the base_uri of your account (e.g. https://na3.docusign.net)");
  }
  if (baseUri.protocol !== "https:" || !API_HOST_PATTERN.test(baseUri.hostname) || baseUri.username || baseUri.password || baseUri.port) throw new Error("DOCUSIGN_BASE_URI must be an https docusign.net address such as https://demo.docusign.net");
  const accountId = (environment.DOCUSIGN_ACCOUNT_ID ?? "").trim();
  if (!/^[A-Za-z0-9-]{1,64}$/.test(accountId)) throw new Error("Set DOCUSIGN_ACCOUNT_ID to your account id (the API Account ID shown in DocuSign Settings > Apps and Keys)");
  return `${baseUri.origin}/restapi/v2.1/accounts/${accountId}`;
}

async function authorize({ url, headers, credential, environment }) {
  const staticToken = (environment?.DOCUSIGN_ACCESS_TOKEN ?? "").trim();
  const token = credential || staticToken;
  if (token) {
    headers.authorization = `Bearer ${token}`;
    return [token];
  }
  const [integrationKey, userId, rawKey] = ["DOCUSIGN_INTEGRATION_KEY", "DOCUSIGN_USER_ID", "DOCUSIGN_PRIVATE_KEY"].map((name) => (environment?.[name] ?? "").trim());
  if (!integrationKey || !userId || !rawKey) {
    throw new PluginError("No credential: set DOCUSIGN_ACCESS_TOKEN, or DOCUSIGN_INTEGRATION_KEY, DOCUSIGN_USER_ID and DOCUSIGN_PRIVATE_KEY for the JWT login", { kind: "auth_error" });
  }
  const authHost = authHostFor(new URL(url).origin, environment);
  const { accessToken, secrets } = await getJwtAccessToken({ integrationKey, userId, privateKey: readPrivateKey(rawKey), authHost, fetchImpl: (...fetchArguments) => globalThis.fetch(...fetchArguments) });
  headers.authorization = `Bearer ${accessToken}`;
  return [...secrets, rawKey];
}

const envelopeId = { in: "path", type: "string", required: true, description: "Envelope id (a GUID, from list_envelopes)" };
const offsetPage = (dataPath) => ({ dataPath, offsetPagination: { offsetParam: "start_position", limitParam: "count", totalPath: "totalSetSize" }, maxLimit: 100, defaultLimit: 25 });
const person = (what) => `[{"name": "Ada Lovelace", "email": "ada@example.com"${what}}]`;
const emailFields = {
  email_subject: { in: "body", type: "string", wireName: "emailSubject", description: "Subject of the email the signers receive" },
  email_message: { in: "body", type: "string", wireName: "emailBlurb", description: "Message in the email the signers receive" },
};
const sendStatus = { in: "body", type: "string", enum: ["sent", "created"], default: "sent", wireName: "status", description: "sent: email the signers now; created: save as a draft in DocuSign to review first" };
const sendOperation = { write: "unsafe", toolPolicy: `optIn:${SEND_OPT_IN_ENV}`, checkHint: "list_envelopes with search_text set to the subject and from_date of today (DocuSign has no idempotency key, so the request is not repeated automatically)" };

const operations = [
  {
    name: "list_envelopes",
    title: "List envelopes (documents sent for signature)",
    description: "Envelopes with status (sent, delivered, completed, declined, voided) changed since a date; give from_date (or envelope ids)",
    path: "/envelopes",
    params: {
      from_date: { in: "query", type: "string", description: "Changes since this date, e.g. 2026-12-01 (required unless envelope_ids is given)" },
      to_date: { in: "query", type: "string", description: "Changes up to this date" },
      status: { in: "query", type: "string", description: "Comma separated: created, sent, delivered, signed, completed, declined, voided" },
      search_text: { in: "query", type: "string", description: "Text in the subject, a recipient name or email" },
      envelope_ids: { in: "query", type: "string", description: "Comma separated envelope ids" },
      order: { in: "query", type: "string", enum: ["asc", "desc"], description: "asc or desc" },
      order_by: { in: "query", type: "string", enum: ["last_modified", "created", "sent", "status", "subject"], description: "Sort field" },
    },
    response: offsetPage("envelopes"),
  },
  { name: "get_envelope", title: "Envelope status", description: "One envelope: status, subject, sender, sent, delivered and completed times", path: "/envelopes/{envelope_id}", params: { envelope_id: envelopeId, include: { in: "query", type: "string", description: "Extra information, comma separated: recipients, documents, custom_fields" } } },
  { name: "list_envelope_recipients", title: "Who has signed?", description: "The signers and others on an envelope with the status of each (sent, delivered, signed, declined)", path: "/envelopes/{envelope_id}/recipients", params: { envelope_id: envelopeId } },
  { name: "list_envelope_documents", title: "Documents of an envelope", description: "The documents of an envelope with their ids (for download_document)", path: "/envelopes/{envelope_id}/documents", params: { envelope_id: envelopeId }, response: { dataPath: "envelopeDocuments" } },
  { name: "get_envelope_audit_events", title: "Envelope history", description: "The audit trail of an envelope: who did what and when", path: "/envelopes/{envelope_id}/audit_events", params: { envelope_id: envelopeId }, response: { dataPath: "auditEvents" } },
  {
    name: "download_document",
    title: "Download the signed document",
    description: `Save a document of an envelope as a PDF in ${DOWNLOAD_DIR_ENV}: a document id, "combined" (all documents in one PDF), "archive" (a zip) or "certificate" (the certificate of completion)`,
    path: "/envelopes/{envelope_id}/documents/{document_id}",
    params: {
      envelope_id: envelopeId,
      document_id: { in: "path", type: "string", required: true, description: 'Document id from list_envelope_documents, or "combined", "archive" or "certificate"' },
      certificate: { in: "query", type: "boolean", description: "With combined: include the certificate of completion" },
    },
    constants: { headers: { accept: "application/pdf, application/zip, application/octet-stream" } },
    response: { binary: { envDir: DOWNLOAD_DIR_ENV, maxBytes: 100 * 1024 * 1024 } },
  },
  { name: "list_templates", title: "List templates", description: "Your reusable document templates with their ids and roles", path: "/templates", params: { search_text: { in: "query", type: "string", description: "Text in the template name" } }, response: offsetPage("envelopeTemplates") },
  { name: "get_template", title: "Get template", description: "One template with its roles (role names for send_envelope_from_template) and documents", path: "/templates/{template_id}", params: { template_id: { in: "path", type: "string", required: true, description: "Template id (a GUID)" } } },
  {
    name: "send_envelope_from_template",
    title: "Send a template for signature",
    description: "Send a template to the people who fill its roles; DocuSign emails them. status created only saves a draft",
    method: "POST",
    path: "/envelopes",
    ...sendOperation,
    params: {
      template_id: { in: "body", type: "string", required: true, wireName: "templateId", description: "Template id (from list_templates)" },
      template_roles: { in: "body", type: "array", items: { type: "object" }, required: true, maxItems: 50, wireName: "templateRoles", description: `Who fills each role: ${person(', "roleName": "Signer"')}` },
      ...emailFields,
      status: sendStatus,
    },
  },
  {
    name: "send_envelope_from_file",
    title: "Send a file for signature",
    description: `Send one or more files from ${UPLOAD_DIR_ENV} to signers, in order; DocuSign emails them. Signers add their signature where the document has signature anchors, or on DocuSign's default page. status created only saves a draft`,
    method: "POST",
    path: "/envelopes",
    ...sendOperation,
    params: {
      files: { in: "body", type: "array", items: { type: "string" }, required: true, maxItems: 10, wireName: "documents", description: `Absolute paths of the files to sign, inside ${UPLOAD_DIR_ENV} (pdf, docx, xlsx, pptx, png, jpg ...)` },
      signers: { in: "body", type: "array", items: { type: "object" }, required: true, maxItems: 50, wireName: "recipients.signers", description: `Signers in signing order: ${person("")}` },
      carbon_copies: { in: "body", type: "array", items: { type: "object" }, maxItems: 50, wireName: "recipients.carbonCopies", description: `People who only get a copy when done: ${person("")}` },
      email_subject: { ...emailFields.email_subject, required: true, minLength: 1 },
      email_message: emailFields.email_message,
      status: sendStatus,
    },
  },
  {
    name: "void_envelope",
    title: "Cancel (void) an envelope",
    description: "Cancel an envelope that is not completed yet; the signers are told it was cancelled and can no longer sign. This cannot be undone",
    method: "PUT",
    path: "/envelopes/{envelope_id}",
    write: "unsafe",
    toolPolicy: `optIn:${VOID_OPT_IN_ENV}`,
    checkHint: "get_envelope and look at the status (voided)",
    params: { envelope_id: envelopeId, reason: { in: "body", type: "string", required: true, minLength: 3, wireName: "voidedReason", description: "Why it is cancelled; the signers see this" } },
    constants: { body: { status: "voided" } },
  },
];

export const restDefinition = defineRestPlugin({
  name: "docusign",
  version: "1.0.0-beta.1",
  description: "DocuSign eSignature: send documents or templates for signature, follow status, list envelopes and templates, download signed documents, and cancel; sending and cancelling need opt-ins for agents, and recipients must be approved",
  apiName: "DocuSign eSignature REST API",
  baseUrl: resolveBaseUrl,
  allowedHostSuffix: ".docusign.net",
  extraEnv: ["DOCUSIGN_BASE_URI", "DOCUSIGN_ACCOUNT_ID", "DOCUSIGN_ACCESS_TOKEN", "DOCUSIGN_INTEGRATION_KEY", "DOCUSIGN_USER_ID", "DOCUSIGN_PRIVATE_KEY", "DOCUSIGN_AUTH_SERVER", UPLOAD_DIR_ENV, DOWNLOAD_DIR_ENV, SEND_OPT_IN_ENV, VOID_OPT_IN_ENV, RECIPIENT_ALLOWLIST_ENV],
  auth: { type: "custom", authorize },
  defaultHeaders: { accept: "application/json" },
  // Errors: {"errorCode": "ENVELOPE_DOES_NOT_EXIST", "message": "..."}
  errors: { messagePath: ["message", "error_description", "error"], codePath: "errorCode", kindByCode: { USER_AUTHENTICATION_FAILED: "auth_error", AUTHORIZATION_INVALID_TOKEN: "auth_error", ENVELOPE_DOES_NOT_EXIST: "not_found", TEMPLATE_ID_INVALID: "not_found", USER_LACKS_PERMISSIONS: "permission_denied", HOURLY_APIINVOCATION_LIMIT_EXCEEDED: "rate_limited" } },
  // Only the listed operations: other endpoints can create signing links and change recipients or accounts.
  apiRequest: false,
  limits: { timeout_ms: 120000, max_concurrency: 4 },
  operations,
});

const wrappers = { send_envelope_from_file: wrapSendFromFile, send_envelope_from_template: wrapSendFromTemplate };
const wrapped = { ...restDefinition, operations: restDefinition.operations.map((operation) => wrappers[operation.name]?.(operation) ?? operation) };
export const pluginDefinition = withToolEffects(wrapped, {
  read: ["list_envelopes", "get_envelope", "list_envelope_recipients", "list_envelope_documents", "get_envelope_audit_events", "download_document", "list_templates", "get_template"],
  write: ["send_envelope_from_template", "send_envelope_from_file", "void_envelope"],
  send: ["send_envelope_from_template", "send_envelope_from_file", "void_envelope"],
});
