import assert from "node:assert/strict";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { pluginDefinition } from "../definition.mjs";

// Fixtures follow the example responses of Dropbox Sign's published OpenAPI description (hellosign/hellosign-openapi,
// examples/json/SignatureRequest*Response.json and TemplateListResponse.json).
const API = "https://api.hellosign.com/v3";
const KEY = "dropbox-sign-contract-api-key";
const REQUEST_ID = "fa5c8a0b0f492d768749333ad6fcc214c111e967";
const signatureRequest = { signature_request_id: REQUEST_ID, title: "Purchase Agreement", subject: "Purchase Agreement", is_complete: true, is_declined: false, has_error: false, requester_email_address: "me@dropboxsign.com", signatures: [{ signature_id: "78caf2a1d01cd39cea2bc1cbb340dac3", signer_email_address: "jack@example.com", signer_name: "Jack", status_code: "signed" }] };
const template = { template_id: "c26b8a16784a872da37ea946b9ddec7c1e11dff6", title: "Purchase order", signer_roles: [{ name: "Client", order: 0 }], cc_roles: [{ name: "Manager" }] };
const listInfo = { page: 1, num_pages: 2, num_results: 30, page_size: 20 };
const absent = { method: "GET", query: "absent" };

describeRestPluginContract(pluginDefinition, {
  environment: { DROPBOX_SIGN_API_KEY: KEY, DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST: "*" },
  checkAuth: (call) => assert.equal(call.headers.authorization, `Basic ${Buffer.from(`${KEY}:`).toString("base64")}`),
  operations: {
    get_account: { args: {}, request: { ...absent, url: `${API}/account` }, response: { body: { account: { account_id: "5b3c4d", email_address: "me@dropboxsign.com", quotas: { api_signature_requests_left: 100 } } } }, expect: { data: { account_id: "5b3c4d", email_address: "me@dropboxsign.com", quotas: { api_signature_requests_left: 100 } } } },
    list_signature_requests: {
      args: { query: "complete:true", limit: 50, cursor: "2" },
      request: { method: "GET", url: `${API}/signature_request/list`, query: { query: "complete:true", page_size: "50", page: "2" } },
      response: { body: { list_info: listInfo, signature_requests: [signatureRequest] } },
      expect: { data: [signatureRequest] },
    },
    get_signature_request: { args: { signature_request_id: REQUEST_ID }, request: { ...absent, url: `${API}/signature_request/${REQUEST_ID}` }, response: { body: { signature_request: signatureRequest } }, expect: { data: signatureRequest } },
    download_files: { args: { signature_request_id: REQUEST_ID, file_type: "pdf" }, request: { method: "GET", url: `${API}/signature_request/files/${REQUEST_ID}`, query: { file_type: "pdf" } } },
    list_templates: { args: {}, request: { method: "GET", url: `${API}/template/list`, query: { page_size: "20" } }, response: { body: { list_info: listInfo, templates: [template] } }, expect: { data: [template] } },
    get_template: { args: { template_id: template.template_id }, request: { ...absent, url: `${API}/template/${template.template_id}` }, response: { body: { template } }, expect: { data: template } },
    send_for_signature: {
      args: { file_path: "https://files.contract.example/contract.pdf", signers: [{ name: "Jack", email_address: "jack@example.com", order: 0 }], request_title: "NDA with Acme", subject: "The NDA we talked about", test_mode: true },
      request: { method: "POST", url: `${API}/signature_request/send`, query: "absent", multipart: { "files[0]": "contract.pdf", "signers[0][name]": "Jack", "signers[0][email_address]": "jack@example.com", "signers[0][order]": "0", title: "NDA with Acme", subject: "The NDA we talked about", test_mode: "true" } },
      response: { body: { signature_request: { ...signatureRequest, test_mode: true, is_complete: false } } },
      expect: { data: { ...signatureRequest, test_mode: true, is_complete: false } },
    },
    send_with_template: {
      args: { template_ids: [template.template_id], signers: [{ role: "Client", name: "George", email_address: "george@example.com" }], ccs: [{ role: "Manager", email_address: "boss@example.com" }], subject: "Purchase Order", test_mode: true },
      request: { method: "POST", url: `${API}/signature_request/send_with_template`, query: "absent", json: { template_ids: [template.template_id], signers: [{ role: "Client", name: "George", email_address: "george@example.com" }], ccs: [{ role: "Manager", email_address: "boss@example.com" }], subject: "Purchase Order", test_mode: true } },
      response: { body: { signature_request: { ...signatureRequest, is_complete: false } } },
    },
    cancel_signature_request: { args: { signature_request_id: REQUEST_ID }, request: { method: "POST", url: `${API}/signature_request/cancel/${REQUEST_ID}`, query: "absent", body: "absent" }, response: { body: {} } },
  },
});
