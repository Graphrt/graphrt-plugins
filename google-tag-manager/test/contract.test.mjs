import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { describeRestPluginContract } from "../lib/shared/rest-plugin-testing.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { createErrorParser } from "../lib/shared/rest-errors.mjs";
import { clearCachedAccessTokens } from "../lib/google-auth.mjs";
import { pluginDefinition, READONLY_SCOPE } from "../definition.mjs";

const API = "https://tagmanager.googleapis.com/tagmanager/v2";
const CONTAINER_PATH = `${API}/accounts/6001/containers/7002`;
const WORKSPACE_PATH = `${CONTAINER_PATH}/workspaces/3`;
const CONTAINER_ARGS = { account_id: "6001", gtm_container_id: "7002" };
const WORKSPACE_ARGS = { ...CONTAINER_ARGS, workspace_id: "3" };
const GA4_TAG = { tagId: "12", name: "GA4 - login_click", type: "gaawe", firingTriggerId: ["5"], parameter: [{ type: "template", key: "eventName", value: "login_click" }] };

describeRestPluginContract(pluginDefinition, {
  checkAuth: (call, credential) => assert.equal(call.headers.authorization, `Bearer ${credential}`),
  operations: {
    list_accounts: {
      args: {},
      request: { method: "GET", url: `${API}/accounts`, query: "absent" },
      response: { body: { account: [{ accountId: "6001", name: "Acme" }] } },
      expect: { data: [{ accountId: "6001", name: "Acme" }] },
    },
    get_account: { args: { account_id: "6001" }, request: { method: "GET", url: `${API}/accounts/6001`, query: "absent" } },
    list_containers: {
      args: { account_id: "6001", cursor: "page-2" },
      request: { method: "GET", url: `${API}/accounts/6001/containers`, query: { pageToken: "page-2" } },
      response: { body: { container: [{ containerId: "7002", publicId: "GTM-ABC123", usageContext: ["web"] }], nextPageToken: "page-3" } },
      expect: { data: [{ containerId: "7002", publicId: "GTM-ABC123", usageContext: ["web"] }], next_cursor: "page-3" },
    },
    get_container: { args: CONTAINER_ARGS, request: { method: "GET", url: CONTAINER_PATH, query: "absent" } },
    list_workspaces: {
      args: CONTAINER_ARGS,
      request: { method: "GET", url: `${CONTAINER_PATH}/workspaces`, query: "absent" },
      response: { body: { workspace: [{ workspaceId: "3", name: "Default Workspace" }] } },
      expect: { data: [{ workspaceId: "3", name: "Default Workspace" }] },
    },
    get_workspace: { args: WORKSPACE_ARGS, request: { method: "GET", url: WORKSPACE_PATH, query: "absent" } },
    list_tags: {
      args: WORKSPACE_ARGS,
      request: { method: "GET", url: `${WORKSPACE_PATH}/tags`, query: "absent" },
      response: { body: { tag: [GA4_TAG] } },
      expect: { data: [GA4_TAG] },
    },
    get_tag: { args: { ...WORKSPACE_ARGS, tag_id: "12" }, request: { method: "GET", url: `${WORKSPACE_PATH}/tags/12`, query: "absent" } },
    list_triggers: {
      args: WORKSPACE_ARGS,
      request: { method: "GET", url: `${WORKSPACE_PATH}/triggers`, query: "absent" },
      response: { body: { trigger: [{ triggerId: "5", type: "click" }] } },
      expect: { data: [{ triggerId: "5", type: "click" }] },
    },
    get_trigger: { args: { ...WORKSPACE_ARGS, trigger_id: "5" }, request: { method: "GET", url: `${WORKSPACE_PATH}/triggers/5`, query: "absent" } },
    list_version_headers: {
      args: { ...CONTAINER_ARGS, include_deleted: true },
      request: { method: "GET", url: `${CONTAINER_PATH}/version_headers`, query: { includeDeleted: "true" } },
      response: { body: { containerVersionHeader: [{ containerVersionId: "41", numTags: "9" }] } },
      expect: { data: [{ containerVersionId: "41", numTags: "9" }] },
    },
    get_version: { args: { ...CONTAINER_ARGS, version_id: "41" }, request: { method: "GET", url: `${CONTAINER_PATH}/versions/41`, query: "absent" } },
    get_live_version: {
      args: CONTAINER_ARGS,
      request: { method: "GET", url: `${CONTAINER_PATH}/versions:live`, query: "absent" },
      response: { body: { containerVersionId: "41", tag: [GA4_TAG], trigger: [{ triggerId: "5", type: "click" }] } },
      expect: { data: { containerVersionId: "41", tag: [GA4_TAG], trigger: [{ triggerId: "5", type: "click" }] } },
    },
  },
});

afterEach(() => clearCachedAccessTokens());

async function runTagManager(operationName, args, { environment = { GOOGLE_ACCESS_TOKEN: "fake-google-token" }, source = "tool", responses = [{ body: {} }] } = {}) {
  const recordingFetch = createRecordingFetch(responses);
  const run = createOperationRunner(pluginDefinition, environment, { fetchImpl: recordingFetch });
  const outcome = await run(operationName, args, { source }).then((output) => ({ output }), (error) => ({ error }));
  return { ...outcome, calls: recordingFetch.calls };
}

test("manifest: every operation is a read tool, no api_request, Google credentials are the env", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.equal(manifest.tools.length, 13);
  assert.equal(manifest.tools.some((tool) => tool.name === "api_request"), false);
  for (const tool of manifest.tools) assert.deepEqual(tool.effects, ["read"], tool.name);
  assert.deepEqual(manifest.permissions.env.sort(), [
    "GOOGLE_ACCESS_TOKEN",
    "GOOGLE_CLIENT_ID",
    "GOOGLE_CLIENT_SECRET",
    "GOOGLE_REFRESH_TOKEN",
    "GOOGLE_SERVICE_ACCOUNT_JSON",
    "GOOGLE_TAG_MANAGER_TOOL_TOKEN_SOURCE",
  ]);
});

test("every operation of the plugin is a GET", async () => {
  const manifest = buildManifest(pluginDefinition);
  const args = { account_id: "6001", gtm_container_id: "7002", workspace_id: "3", tag_id: "12", trigger_id: "5", version_id: "41" };
  for (const tool of manifest.tools) {
    const { error, calls } = await runTagManager(tool.name, args);
    if (error) throw error;
    assert.equal(calls[0].method, "GET", tool.name);
    assert.equal(calls[0].body, undefined, tool.name);
  }
});

test("ids are path segments: slashes and dots cannot leave the container", async () => {
  const { error, calls } = await runTagManager("get_tag", { ...WORKSPACE_ARGS, tag_id: "../../versions:live" });
  if (error) throw error;
  assert.equal(calls[0].path, "/tagmanager/v2/accounts/6001/containers/7002/workspaces/3/tags/..%2F..%2Fversions%3Alive");
});

test("a missing id is invalid_input and sends nothing", async () => {
  const { error, calls } = await runTagManager("get_live_version", { account_id: "6001" });
  assert.equal(error?.kind, "invalid_input");
  assert.equal(calls.length, 0);
});

test("GTM errors map by status code", () => {
  const parseDeclared = createErrorParser(pluginDefinition.restSpec.errors);
  const cases = [
    [403, "permission_denied", { error: { code: 403, message: "Tag Manager API has not been used in project 1 before or it is disabled.", status: "PERMISSION_DENIED" } }],
    [404, "not_found", { error: { code: 404, message: "Not found or permission denied", status: "NOT_FOUND" } }],
    [429, "rate_limited", { error: { code: 429, message: "Quota exceeded", status: "RESOURCE_EXHAUSTED" } }],
    [401, "auth_error", { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } }],
  ];
  for (const [status, kind, body] of cases) assert.equal(parseDeclared(status, body).kind, kind, body.error.message);
});

test("a service account asks for the read-only scope only", async (context) => {
  const requestedScopes = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    const assertion = new URLSearchParams(String(init.body)).get("assertion");
    requestedScopes.push(JSON.parse(Buffer.from(assertion.split(".")[1], "base64url").toString("utf8")).scope);
    return new Response(JSON.stringify({ access_token: "fake-token-1", expires_in: 3600 }), { status: 200, headers: { "content-type": "application/json" } });
  };
  context.after(() => {
    globalThis.fetch = originalFetch;
  });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const keyFilePath = join(mkdtempSync(join(tmpdir(), "gtm-sa-")), "key.json");
  writeFileSync(keyFilePath, JSON.stringify({ type: "service_account", client_email: "fake@fake-project.iam.gserviceaccount.com", private_key: privateKey.export({ type: "pkcs8", format: "pem" }) }));
  const { error, calls } = await runTagManager("list_accounts", {}, { environment: { GOOGLE_SERVICE_ACCOUNT_JSON: keyFilePath }, source: "node" });
  if (error) throw error;
  assert.deepEqual(requestedScopes, [READONLY_SCOPE]);
  assert.equal(calls[0].headers.authorization, "Bearer fake-token-1");
});
