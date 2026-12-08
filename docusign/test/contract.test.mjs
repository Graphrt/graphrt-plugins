import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the models of DocuSign's published OpenAPI description (esignature.rest.swagger-v2.1.json):
// envelopeSummary, envelopesInformation, recipients, envelopeDocumentsResult, envelopeTemplateResults.
const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const API = `https://demo.docusign.net/restapi/v2.1/accounts/${ACCOUNT}`;
const TOKEN = "docusign-contract-access-token";
const ENVELOPE = "93be49ab-afa8-4a2c-9b4c-f752070d71ec";
const uploadDirectory = mkdtempSync(join(tmpdir(), "docusign-upload-"));
const contractFile = join(uploadDirectory, "contract.pdf");
writeFileSync(contractFile, "%PDF-1.4 contract");
const absent = { method: "GET", query: "absent" };
const page = { totalSetSize: "30", startPosition: "0", resultSetSize: "25" };
const envelope = { envelopeId: ENVELOPE, status: "completed", emailSubject: "Please sign the contract", sentDateTime: "2026-12-01T03:00:00.0000000Z", completedDateTime: "2026-12-02T04:00:00.0000000Z" };

describeRestPluginContract(pluginDefinition, {
  environment: { DOCUSIGN_BASE_URI: "https://demo.docusign.net", DOCUSIGN_ACCOUNT_ID: ACCOUNT, DOCUSIGN_ACCESS_TOKEN: TOKEN, DOCUSIGN_UPLOAD_DIR: uploadDirectory, DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST: "*" },
  checkAuth: (call) => assert.equal(call.headers.authorization, `Bearer ${TOKEN}`),
  operations: {
    list_envelopes: {
      args: { from_date: "2026-12-01", status: "sent,completed", search_text: "contract", order: "desc", order_by: "last_modified", limit: 25, cursor: "25" },
      request: { method: "GET", url: `${API}/envelopes`, query: { from_date: "2026-12-01", status: "sent,completed", search_text: "contract", order: "desc", order_by: "last_modified", count: "25", start_position: "25" } },
      response: { body: { ...page, envelopes: [envelope] } },
      expect: { data: [envelope] },
    },
    get_envelope: { args: { envelope_id: ENVELOPE, include: "recipients" }, request: { method: "GET", url: `${API}/envelopes/${ENVELOPE}`, query: { include: "recipients" } }, response: { body: envelope }, expect: { data: envelope } },
    list_envelope_recipients: { args: { envelope_id: ENVELOPE }, request: { ...absent, url: `${API}/envelopes/${ENVELOPE}/recipients` }, response: { body: { signers: [{ recipientId: "1", name: "Ada Lovelace", email: "ada@example.com", status: "completed" }], recipientCount: "1" } } },
    list_envelope_documents: { args: { envelope_id: ENVELOPE }, request: { ...absent, url: `${API}/envelopes/${ENVELOPE}/documents` }, response: { body: { envelopeId: ENVELOPE, envelopeDocuments: [{ documentId: "1", name: "contract.pdf", type: "content", pages: "3" }] } }, expect: { data: [{ documentId: "1", name: "contract.pdf", type: "content", pages: "3" }] } },
    get_envelope_audit_events: { args: { envelope_id: ENVELOPE }, request: { ...absent, url: `${API}/envelopes/${ENVELOPE}/audit_events` }, response: { body: { auditEvents: [{ eventFields: [{ name: "Action", value: "Signed" }] }] } }, expect: { data: [{ eventFields: [{ name: "Action", value: "Signed" }] }] } },
    download_document: { args: { envelope_id: ENVELOPE, document_id: "combined", certificate: true }, request: { method: "GET", url: `${API}/envelopes/${ENVELOPE}/documents/combined`, query: { certificate: "true" } } },
    list_templates: { args: { search_text: "NDA" }, request: { method: "GET", url: `${API}/templates`, query: { search_text: "NDA", count: "25" } }, response: { body: { ...page, envelopeTemplates: [{ templateId: "t-1", name: "NDA" }] } }, expect: { data: [{ templateId: "t-1", name: "NDA" }] } },
    get_template: { args: { template_id: "t-1" }, request: { ...absent, url: `${API}/templates/t-1` }, response: { body: { templateId: "t-1", name: "NDA", recipients: { signers: [{ roleName: "Signer" }] } } } },
    send_envelope_from_template: {
      args: { template_id: "t-1", template_roles: [{ roleName: "Signer", name: "Ada Lovelace", email: "ada@example.com" }], email_subject: "Please sign the NDA" },
      request: { method: "POST", url: `${API}/envelopes`, query: "absent", json: { templateId: "t-1", templateRoles: [{ roleName: "Signer", name: "Ada Lovelace", email: "ada@example.com" }], emailSubject: "Please sign the NDA", status: "sent" } },
      response: { body: { envelopeId: ENVELOPE, uri: `/envelopes/${ENVELOPE}`, statusDateTime: "2026-12-01T03:00:00.0000000Z", status: "sent" } },
    },
    send_envelope_from_file: {
      args: { files: [contractFile], signers: [{ name: "Ada Lovelace", email: "ada@example.com" }], email_subject: "Please sign the contract", status: "created" },
      request: {
        method: "POST",
        url: `${API}/envelopes`,
        query: "absent",
        json: {
          documents: [{ documentBase64: Buffer.from("%PDF-1.4 contract").toString("base64"), name: "contract.pdf", fileExtension: "pdf", documentId: "1" }],
          recipients: { signers: [{ recipientId: "1", routingOrder: "1", name: "Ada Lovelace", email: "ada@example.com" }] },
          emailSubject: "Please sign the contract",
          status: "created",
        },
      },
      response: { body: { envelopeId: ENVELOPE, status: "created" } },
    },
    void_envelope: { args: { envelope_id: ENVELOPE, reason: "Wrong version" }, request: { method: "PUT", url: `${API}/envelopes/${ENVELOPE}`, query: "absent", json: { voidedReason: "Wrong version", status: "voided" } }, response: { body: { envelopeId: ENVELOPE } } },
  },
});
