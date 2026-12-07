import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition, resolveBaseUrl } from "../definition.mjs";

const publicResolver = async () => ["93.184.216.34"];
const ENVIRONMENT = { ZENDESK_SUBDOMAIN: "acme", ZENDESK_EMAIL: "agent@example.com", ZENDESK_API_TOKEN: "zd-api-token-value" };

function runner(environment, responses = [{ body: { user: {} } }]) {
  const fetchImpl = createRecordingFetch(responses);
  return { fetchImpl, run: createOperationRunner(pluginDefinition, environment, { fetchImpl, resolveHostAddresses: publicResolver }) };
}

test("the subdomain is checked so the token can only go to Zendesk", () => {
  assert.equal(resolveBaseUrl({ ZENDESK_SUBDOMAIN: "Acme-Support" }), "https://acme-support.zendesk.com/api/v2");
  for (const bad of [undefined, "", "evil.com/x", "a.b", "-x", "x@y", "acme.zendesk.com"]) assert.throws(() => resolveBaseUrl({ ZENDESK_SUBDOMAIN: bad }), /ZENDESK_SUBDOMAIN/, String(bad));
});

test("API token auth is Basic email/token:token; a node's access_token is an OAuth bearer", async () => {
  const { run, fetchImpl } = runner(ENVIRONMENT, [{ body: { user: {} } }, { body: { user: {} } }]);
  await run("get_me", {}, { source: "tool" });
  assert.equal(fetchImpl.calls[0].headers.authorization, `Basic ${Buffer.from("agent@example.com/token:zd-api-token-value").toString("base64")}`);
  await run("get_me", { access_token: "oauth-token" }, { source: "node" });
  assert.equal(fetchImpl.calls[1].headers.authorization, "Bearer oauth-token");
});

test("a missing email is a clear auth_error and no request is sent", async () => {
  const { run, fetchImpl } = runner({ ZENDESK_SUBDOMAIN: "acme", ZENDESK_API_TOKEN: "t" });
  await assert.rejects(run("get_me", {}, { source: "tool" }), { kind: "auth_error", message: /ZENDESK_EMAIL/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("the token and its Basic encoding never appear in errors", async () => {
  const { run } = runner(ENVIRONMENT, [{ status: 422, body: { error: "RecordInvalid", description: `Record validation errors for zd-api-token-value ${Buffer.from("agent@example.com/token:zd-api-token-value").toString("base64")}` } }]);
  await assert.rejects(run("create_ticket", { subject: "s", description: "d" }, { source: "node" }), (error) => !error.message.includes("zd-api-token-value") && !error.message.includes(Buffer.from("agent@example.com/token:zd-api-token-value").toString("base64")) && /Record validation/.test(error.message));
});

test("search follows Zendesk's next_page link on the same account only", async () => {
  const { run, fetchImpl } = runner(ENVIRONMENT, [
    { body: { results: [{ id: 1 }], next_page: "https://acme.zendesk.com/api/v2/search.json?page=2&query=x" } },
    { body: { results: [{ id: 2 }], next_page: null } },
  ]);
  const first = await run("search", { query: "type:ticket" }, { source: "tool" });
  assert.equal(first.next_cursor, "https://acme.zendesk.com/api/v2/search.json?page=2&query=x");
  await run("search", { query: "type:ticket", cursor: first.next_cursor }, { source: "tool" });
  assert.equal(fetchImpl.calls[1].url, "https://acme.zendesk.com/api/v2/search.json?page=2&query=x");
  const elsewhere = runner(ENVIRONMENT);
  await assert.rejects(elsewhere.run("search", { query: "type:ticket", cursor: "https://evil.example/api/v2/search" }, { source: "tool" }), { kind: "invalid_input" });
});

test("agents need ZENDESK_TOOL_ALLOW_WRITE for changes and ZENDESK_TOOL_ALLOW_REPLY to write to the customer", async () => {
  const { run, fetchImpl } = runner(ENVIRONMENT);
  await assert.rejects(run("update_ticket", { ticket_id: "1", status: "solved" }, { source: "tool" }), { message: /ZENDESK_TOOL_ALLOW_WRITE/ });
  await assert.rejects(run("add_internal_note", { ticket_id: "1", body: "x" }, { source: "tool" }), { message: /ZENDESK_TOOL_ALLOW_WRITE/ });
  await assert.rejects(run("reply_to_customer", { ticket_id: "1", body: "x" }, { source: "tool" }), { message: /ZENDESK_TOOL_ALLOW_REPLY/ });
  assert.equal(fetchImpl.calls.length, 0);
  const allowed = runner({ ...ENVIRONMENT, ZENDESK_TOOL_ALLOW_WRITE: "1" });
  await assert.rejects(allowed.run("reply_to_customer", { ticket_id: "1", body: "x" }, { source: "tool" }), { message: /ZENDESK_TOOL_ALLOW_REPLY/ });
});

test("the manifest marks the customer-facing reply as send and the rest of the writes as write", () => {
  const effects = Object.fromEntries(buildManifest(pluginDefinition).tools.map((tool) => [tool.name, tool.effects]));
  assert.deepEqual(effects.reply_to_customer, ["write", "send"]);
  assert.deepEqual(effects.create_ticket, ["write"]);
  assert.deepEqual(effects.list_tickets, ["read"]);
  assert.equal(buildManifest(pluginDefinition).version, "1.0.0-beta.1");
});

test("a reply is never retried after an unknown outcome", async () => {
  const { run, fetchImpl } = runner({ ...ENVIRONMENT, ZENDESK_TOOL_ALLOW_REPLY: "1" }, [{ status: 503, body: { error: "unavailable" } }, { body: { ticket: {} } }]);
  await assert.rejects(run("reply_to_customer", { ticket_id: "1", body: "hello" }, { source: "tool" }), /outcome unknown/);
  assert.equal(fetchImpl.calls.length, 1);
});
