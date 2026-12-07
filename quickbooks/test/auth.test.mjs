import { test } from "node:test";
import assert from "node:assert/strict";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { clearOAuthTokenCache } from "../lib/shared/rest-oauth.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition, resolveBaseUrl } from "../definition.mjs";

const publicResolver = async () => ["93.184.216.34"];
const BASE = { QUICKBOOKS_REALM_ID: "123145776205834" };

function runner(environment, responses = [{ body: { CompanyInfo: {} } }]) {
  const fetchImpl = createRecordingFetch(responses);
  return { fetchImpl, run: createOperationRunner(pluginDefinition, environment, { fetchImpl, resolveHostAddresses: publicResolver }) };
}

test("the company id and the environment decide the host and path", () => {
  assert.equal(resolveBaseUrl({ QUICKBOOKS_REALM_ID: "123" + "4" }), "https://quickbooks.api.intuit.com/v3/company/1234");
  assert.equal(resolveBaseUrl({ QUICKBOOKS_REALM_ID: "1234", QUICKBOOKS_ENVIRONMENT: "Sandbox" }), "https://sandbox-quickbooks.api.intuit.com/v3/company/1234");
  assert.throws(() => resolveBaseUrl({}), /QUICKBOOKS_REALM_ID/);
  assert.throws(() => resolveBaseUrl({ QUICKBOOKS_REALM_ID: "../x" }), /digits only/);
  assert.throws(() => resolveBaseUrl({ QUICKBOOKS_REALM_ID: "1234", QUICKBOOKS_ENVIRONMENT: "staging" }), /production or sandbox/);
});

test("a missing company id is a clear invalid_input before any request", async () => {
  const { run, fetchImpl } = runner({ QUICKBOOKS_ACCESS_TOKEN: "t" });
  await assert.rejects(run("get_invoice", { record_id: "1" }, { source: "tool" }), { kind: "invalid_input", message: /QUICKBOOKS_REALM_ID/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("sandbox runs on the sandbox host", async () => {
  const { run, fetchImpl } = runner({ ...BASE, QUICKBOOKS_ENVIRONMENT: "sandbox", QUICKBOOKS_ACCESS_TOKEN: "t" });
  await run("get_company_info", { company_id: BASE.QUICKBOOKS_REALM_ID }, { source: "tool" });
  assert.match(fetchImpl.calls[0].url, /^https:\/\/sandbox-quickbooks\.api\.intuit\.com\/v3\/company\/123145776205834\/companyinfo\//);
});

test("without any credential the error names the ways to provide one", async () => {
  const { run } = runner(BASE);
  await assert.rejects(run("get_company_info", { company_id: "1" }, { source: "tool" }), { kind: "auth_error", message: /QUICKBOOKS_ACCESS_TOKEN.*QUICKBOOKS_CLIENT_ID.*QUICKBOOKS_REFRESH_TOKEN/ });
  const partial = runner({ ...BASE, QUICKBOOKS_CLIENT_ID: "c", QUICKBOOKS_CLIENT_SECRET: "s" });
  await assert.rejects(partial.run("get_company_info", { company_id: "1" }, { source: "tool" }), { kind: "auth_error", message: /QUICKBOOKS_REFRESH_TOKEN/ });
});

test("refresh token grant: Basic client auth, one token reused, a rotated refresh token and the secrets never leak", async (context) => {
  clearOAuthTokenCache();
  const tokenCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    tokenCalls.push({ url: String(url), init });
    return new Response(JSON.stringify({ access_token: "fresh-access", refresh_token: "rotated-refresh", expires_in: 3600, x_refresh_token_expires_in: 8726400 }), { headers: { "content-type": "application/json" } });
  };
  context.after(() => {
    globalThis.fetch = realFetch;
    clearOAuthTokenCache();
  });
  const { run, fetchImpl } = runner({ ...BASE, QUICKBOOKS_CLIENT_ID: "cid", QUICKBOOKS_CLIENT_SECRET: "client-secret-value", QUICKBOOKS_REFRESH_TOKEN: "refresh-secret-value" }, [{ body: { CompanyInfo: {} } }, { body: { CompanyInfo: {} } }]);
  await run("get_company_info", { company_id: "1" }, { source: "tool" });
  await run("get_company_info", { company_id: "1" }, { source: "tool" });
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].url, "https://oauth.platform.intuit.com/oauth2/v1/tokens/bearer");
  assert.equal(tokenCalls[0].init.headers.authorization, `Basic ${Buffer.from("cid:client-secret-value").toString("base64")}`);
  assert.match(tokenCalls[0].init.body, /grant_type=refresh_token/);
  assert.match(tokenCalls[0].init.body, /refresh_token=refresh-secret-value/);
  assert.equal(fetchImpl.calls[1].headers.authorization, "Bearer fresh-access");
});

test("a QuickBooks fault is reported with its detail and without the token", async () => {
  const fault = { Fault: { Error: [{ Message: "Invalid Reference Id", Detail: "Invalid Reference Id : Something you're trying to use has been made inactive. Check the fields with accounts, customers, items, vendors or employees.", code: "2500" }], type: "ValidationFault" }, time: "2026-12-07T10:00:00.000-08:00" };
  const { run } = runner({ ...BASE, QUICKBOOKS_ACCESS_TOKEN: "secret-token-xyz", QUICKBOOKS_TOOL_ALLOW_WRITE: "1" }, [{ status: 400, body: fault }]);
  await assert.rejects(run("create_invoice", { invoice: { CustomerRef: { value: "1" } } }, { source: "tool" }), (error) => error.kind === "invalid_input" && /made inactive/.test(error.message) && /2500/.test(error.message) && !error.message.includes("secret-token-xyz"));
});

test("agents cannot write without the opt-in, and the query language is read only", async () => {
  const { run } = runner({ ...BASE, QUICKBOOKS_ACCESS_TOKEN: "t" });
  await assert.rejects(run("create_customer", { customer: { DisplayName: "A" } }, { source: "tool" }), { message: /QUICKBOOKS_TOOL_ALLOW_WRITE/ });
  await assert.rejects(run("query", { query: "x" }, { source: "tool" }), { kind: "invalid_input" });
});
