import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { createMekariAuthorize } from "../lib/mekari-hmac.mjs";
import { pluginDefinition, resolveBaseUrl } from "../definition.mjs";

const publicResolver = async () => ["93.184.216.34"];
const ENVIRONMENT = { TALENTA_CLIENT_ID: "client-id-1", TALENTA_CLIENT_SECRET: "hmac-secret-value" };

function runner(environment, responses = [{ body: { data: { branches: [], pagination: { last_page: 1 } } } }]) {
  const fetchImpl = createRecordingFetch(responses);
  return { fetchImpl, run: createOperationRunner(pluginDefinition, environment, { fetchImpl, resolveHostAddresses: publicResolver }) };
}

test("the signature matches Mekari's documented algorithm for a known date, path and secret", () => {
  const headers = {};
  const realDate = Date;
  globalThis.Date = class extends realDate { toUTCString() { return "Wed, 28 Oct 2020 06:23:23 GMT"; } };
  try {
    const authorize = createMekariAuthorize({ usernameEnv: "ID_ENV" });
    const secrets = authorize({ method: "GET", url: "https://api.mekari.com/v2/talenta/v3/employees?page=1&limit=10", headers, credential: "s3cret", environment: { ID_ENV: "my-user" } });
    const expected = createHmac("sha256", "s3cret").update("date: Wed, 28 Oct 2020 06:23:23 GMT\nGET /v2/talenta/v3/employees?page=1&limit=10 HTTP/1.1").digest("base64");
    assert.equal(headers.date, "Wed, 28 Oct 2020 06:23:23 GMT");
    assert.equal(headers.authorization, `hmac username="my-user", algorithm="hmac-sha256", headers="date request-line", signature="${expected}"`);
    assert.deepEqual(secrets, [expected]);
  } finally {
    globalThis.Date = realDate;
  }
});

test("the client id is required, and a quote or newline in it is refused", () => {
  const authorize = createMekariAuthorize({ usernameEnv: "ID_ENV" });
  for (const environment of [{}, { ID_ENV: "" }, { ID_ENV: 'a"b' }, { ID_ENV: "a\nb" }]) {
    assert.throws(() => authorize({ method: "GET", url: "https://api.mekari.com/x", headers: {}, credential: "s", environment }), { kind: "auth_error", message: /ID_ENV/ });
  }
});

test("production and sandbox gateways; anything else is refused", () => {
  assert.equal(resolveBaseUrl({}), "https://api.mekari.com/v2/talenta");
  assert.equal(resolveBaseUrl({ TALENTA_ENVIRONMENT: "Sandbox" }), "https://sandbox-api.mekari.com/v2/talenta");
  assert.throws(() => resolveBaseUrl({ TALENTA_ENVIRONMENT: "staging" }), /production or sandbox/);
});

test("a missing client secret or client id is a clear auth_error before any request", async () => {
  for (const environment of [{ TALENTA_CLIENT_ID: "id" }, { TALENTA_CLIENT_SECRET: "s" }]) {
    const { run, fetchImpl } = runner(environment);
    await assert.rejects(run("list_branches", {}, { source: "tool" }), { kind: "auth_error", message: /TALENTA_CLIENT_(ID|SECRET)/ });
    assert.equal(fetchImpl.calls.length, 0);
  }
});

test("the secret and the signature never appear in errors", async () => {
  const { run } = runner(ENVIRONMENT, [{ status: 401, body: { message: "Invalid signature hmac-secret-value" } }]);
  await assert.rejects(run("list_branches", {}, { source: "node" }), (error) => error.kind === "auth_error" && !error.message.includes("hmac-secret-value"));
});

test("the sandbox host is used when asked", async () => {
  const { run, fetchImpl } = runner({ ...ENVIRONMENT, TALENTA_ENVIRONMENT: "sandbox" });
  await run("list_branches", {}, { source: "tool" });
  assert.match(fetchImpl.calls[0].url, /^https:\/\/sandbox-api\.mekari\.com\/v2\/talenta\/v3\/company\/branches/);
});

test("employee personal data needs an opt-in for agents; nodes are unaffected", async () => {
  const { run, fetchImpl } = runner(ENVIRONMENT, [{ body: { data: { employees: [], pagination: { last_page: 1 } } } }]);
  await assert.rejects(run("list_employees", {}, { source: "tool" }), { message: /TALENTA_TOOL_ALLOW_PERSONAL_DATA/ });
  assert.equal(fetchImpl.calls.length, 0);
  await run("list_employees", {}, { source: "node" });
  assert.equal(fetchImpl.calls.length, 1);
});

test("read only: every tool is a read, and payroll, salary and loan endpoints are not reachable", () => {
  const manifest = buildManifest(pluginDefinition);
  assert.ok(manifest.tools.every((tool) => tool.effects.join() === "read"));
  assert.ok(!manifest.tools.some((tool) => tool.name === "api_request"));
  assert.ok(!manifest.nodes.some((node) => /payroll|salary|loan/.test(node.kind)));
  assert.equal(manifest.version, "1.0.0-beta.1");
});

test("the list of pages continues until the last page", async () => {
  const { run } = runner(ENVIRONMENT, [{ body: { data: { branches: [{ branch_id: 1 }], pagination: { current_page: 1, last_page: 2 } } } }, { body: { data: { branches: [{ branch_id: 2 }], pagination: { current_page: 2, last_page: 2 } } } }]);
  const first = await run("list_branches", {}, { source: "tool" });
  assert.equal(first.next_cursor, "2");
  const second = await run("list_branches", { cursor: first.next_cursor }, { source: "tool" });
  assert.equal(second.next_cursor, null);
});
