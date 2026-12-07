import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition, resolveBaseUrl } from "../definition.mjs";

const publicResolver = async () => ["93.184.216.34"];
const ENVIRONMENT = { FRESHDESK_DOMAIN: "acme", FRESHDESK_API_KEY: "fd-api-key-value" };

function runner(environment, responses = [{ body: [] }]) {
  const fetchImpl = createRecordingFetch(responses);
  return { fetchImpl, run: createOperationRunner(pluginDefinition, environment, { fetchImpl, resolveHostAddresses: publicResolver }) };
}

test("the domain is checked so the API key can only go to Freshdesk (with or without the suffix)", () => {
  assert.equal(resolveBaseUrl({ FRESHDESK_DOMAIN: "Acme" }), "https://acme.freshdesk.com/api/v2");
  assert.equal(resolveBaseUrl({ FRESHDESK_DOMAIN: "acme.freshdesk.com" }), "https://acme.freshdesk.com/api/v2");
  for (const bad of [undefined, "", "evil.com/x", "a.b", "-x", "x@y"]) assert.throws(() => resolveBaseUrl({ FRESHDESK_DOMAIN: bad }), /FRESHDESK_DOMAIN/, String(bad));
});

test("a missing API key is a clear auth_error", async () => {
  const { run, fetchImpl } = runner({ FRESHDESK_DOMAIN: "acme" });
  await assert.rejects(run("get_me", {}, { source: "tool" }), { kind: "auth_error", message: /FRESHDESK_API_KEY/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("a validation error shows Freshdesk's own message and never the key", async () => {
  const { run } = runner(ENVIRONMENT, [{ status: 400, body: { description: "Validation failed", errors: [{ field: "email", message: "It should be in the 'valid email address' format fd-api-key-value", code: "invalid_value" }] } }]);
  await assert.rejects(run("create_ticket", { subject: "s", description: "d", email: "bad" }, { source: "node" }), (error) => error.kind === "invalid_input" && /valid email address/.test(error.message) && !error.message.includes("fd-api-key-value"));
});

test("rate limits are retried for reads", async () => {
  const { run, fetchImpl } = runner(ENVIRONMENT, [{ status: 429, headers: { "retry-after": "0" }, body: { description: "You have exceeded the limit" } }, { body: [{ id: 1 }] }]);
  const result = await run("list_tickets", {}, { source: "tool" });
  assert.deepEqual(result.data, [{ id: 1 }]);
  assert.equal(fetchImpl.calls.length, 2);
});

test("agents need FRESHDESK_TOOL_ALLOW_WRITE for changes and FRESHDESK_TOOL_ALLOW_REPLY to write to the customer", async () => {
  const { run, fetchImpl } = runner(ENVIRONMENT);
  await assert.rejects(run("create_ticket", { subject: "s", description: "d", email: "a@example.com" }, { source: "tool" }), { message: /FRESHDESK_TOOL_ALLOW_WRITE/ });
  await assert.rejects(run("add_private_note", { ticket_id: 1, body: "x" }, { source: "tool" }), { message: /FRESHDESK_TOOL_ALLOW_WRITE/ });
  await assert.rejects(run("reply_to_customer", { ticket_id: 1, body: "x" }, { source: "tool" }), { message: /FRESHDESK_TOOL_ALLOW_REPLY/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("a reply takes no cc or bcc: it can only go to the ticket's own requester", () => {
  const reply = buildManifest(pluginDefinition).tools.find((tool) => tool.name === "reply_to_customer");
  assert.deepEqual(Object.keys(reply.parameters.properties).sort(), ["body", "ticket_id"]);
  assert.deepEqual(reply.effects, ["write", "send"]);
});

test("path ids cannot escape the tickets path", async () => {
  const { run } = runner(ENVIRONMENT);
  await assert.rejects(run("get_ticket", { ticket_id: "../agents" }, { source: "tool" }), { kind: "invalid_input" });
});
