import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { clearOAuthTokenCache } from "../lib/shared/rest-oauth.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

const TENANT = "11111111-2222-3333-4444-555555555555";
const publicResolver = async () => ["93.184.216.34"];

function runner(environment, apiResponses = [{ body: { Organisations: [] } }]) {
  const fetchImpl = createRecordingFetch(apiResponses);
  return { fetchImpl, run: createOperationRunner(pluginDefinition, environment, { fetchImpl, resolveHostAddresses: publicResolver }) };
}

test("a static access token and the tenant id go on every accounting call", async () => {
  const { run, fetchImpl } = runner({ XERO_ACCESS_TOKEN: "static-token", XERO_TENANT_ID: TENANT });
  await run("get_organisation", {}, { source: "tool" });
  assert.equal(fetchImpl.calls[0].headers.authorization, "Bearer static-token");
  assert.equal(fetchImpl.calls[0].headers["xero-tenant-id"], TENANT);
  assert.equal(fetchImpl.calls[0].headers.accept, "application/json");
});

test("list_connections needs no tenant id and sends none", async () => {
  const { run, fetchImpl } = runner({ XERO_ACCESS_TOKEN: "static-token" }, [{ body: [] }]);
  await run("list_connections", {}, { source: "tool" });
  assert.equal(fetchImpl.calls[0].url, "https://api.xero.com/connections");
  assert.equal(fetchImpl.calls[0].headers["xero-tenant-id"], undefined);
});

test("a missing or malformed tenant id is a clear auth_error before any request", async () => {
  for (const tenant of [undefined, "", "not-a-uuid", "../../x"]) {
    const { run, fetchImpl } = runner({ XERO_ACCESS_TOKEN: "static-token", ...(tenant === undefined ? {} : { XERO_TENANT_ID: tenant }) });
    await assert.rejects(run("get_organisation", {}, { source: "tool" }), { kind: "auth_error", message: /XERO_TENANT_ID.*list_connections/ });
    assert.equal(fetchImpl.calls.length, 0);
  }
});

test("without any credential the error names every way to provide one", async () => {
  const { run } = runner({ XERO_TENANT_ID: TENANT });
  await assert.rejects(run("get_organisation", {}, { source: "tool" }), { kind: "auth_error", message: /XERO_ACCESS_TOKEN.*XERO_CLIENT_ID.*XERO_CLIENT_SECRET/ });
});

test("a node's access_token wins over the environment", async () => {
  const { run, fetchImpl } = runner({ XERO_ACCESS_TOKEN: "static-token", XERO_TENANT_ID: TENANT });
  await run("get_organisation", { access_token: "node-token" }, { source: "node" });
  assert.equal(fetchImpl.calls[0].headers.authorization, "Bearer node-token");
});

test("client credentials: the plugin fetches one token with Basic auth, reuses it, and never leaks the secret", async (context) => {
  clearOAuthTokenCache();
  const tokenCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    tokenCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ access_token: "fresh-token", expires_in: 1800, token_type: "Bearer" }), { headers: { "content-type": "application/json" } });
  };
  context.after(() => {
    globalThis.fetch = realFetch;
    clearOAuthTokenCache();
  });
  const { run, fetchImpl } = runner({ XERO_CLIENT_ID: "cid", XERO_CLIENT_SECRET: "super-secret-value", XERO_TENANT_ID: TENANT }, [{ body: { Organisations: [] } }, { body: { Organisations: [] } }]);
  await run("get_organisation", {}, { source: "tool" });
  await run("get_organisation", {}, { source: "tool" });
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].url, "https://identity.xero.com/connect/token");
  assert.equal(tokenCalls[0].init.headers.authorization, `Basic ${Buffer.from("cid:super-secret-value").toString("base64")}`);
  assert.match(tokenCalls[0].init.body, /grant_type=client_credentials/);
  assert.equal(fetchImpl.calls[1].headers.authorization, "Bearer fresh-token");
});

test("a refused token request is an auth_error that does not print the secret", async (context) => {
  clearOAuthTokenCache();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "invalid_client", error_description: "bad super-secret-value" }), { status: 400, headers: { "content-type": "application/json" } });
  context.after(() => {
    globalThis.fetch = realFetch;
    clearOAuthTokenCache();
  });
  const { run } = runner({ XERO_CLIENT_ID: "cid", XERO_CLIENT_SECRET: "super-secret-value", XERO_TENANT_ID: TENANT });
  await assert.rejects(run("get_organisation", {}, { source: "tool" }), (error) => error.kind === "auth_error" && !error.message.includes("super-secret-value") && /invalid_client/.test(error.message));
});

test("a Xero validation error comes back as plain invalid_input", async () => {
  const { run } = runner({ XERO_ACCESS_TOKEN: "t", XERO_TENANT_ID: TENANT, XERO_TOOL_ALLOW_WRITE: "1" }, [{ status: 400, body: { ErrorNumber: 10, Type: "ValidationException", Message: "A validation exception occurred" } }]);
  await assert.rejects(run("create_invoices", { invoices: [{ Type: "ACCREC" }] }, { source: "tool" }), { kind: "invalid_input", message: /validation exception/ });
});

test("agents need the opt-in for writes; reads are open", async () => {
  const { run } = runner({ XERO_ACCESS_TOKEN: "t", XERO_TENANT_ID: TENANT });
  await assert.rejects(run("create_contacts", { contacts: [{ Name: "A" }] }, { source: "tool" }), { message: /XERO_TOOL_ALLOW_WRITE/ });
});
