import { test } from "node:test";
import assert from "node:assert/strict";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { clearSessionCache, normalizeHost } from "../lib/session.mjs";
import { pluginDefinition, resolveBaseUrl } from "../definition.mjs";

const publicResolver = async () => ["93.184.216.34"];
const HOST = "https://public.accurate.id";
const ENVIRONMENT = { ACCURATE_ACCESS_TOKEN: "acc-token-value", ACCURATE_HOST: HOST, ACCURATE_DATABASE_ID: "1156" };

function runner(environment, responses, openDb) {
  clearSessionCache();
  const realFetch = globalThis.fetch;
  const sessionCalls = [];
  globalThis.fetch = async (url, init) => {
    sessionCalls.push({ url: String(url), headers: init.headers });
    return openDb();
  };
  const fetchImpl = createRecordingFetch(responses);
  const run = createOperationRunner(pluginDefinition, environment, { fetchImpl, resolveHostAddresses: publicResolver });
  return { run, fetchImpl, sessionCalls, restore: () => { globalThis.fetch = realFetch; clearSessionCache(); } };
}
const opened = (host = HOST) => () => new Response(JSON.stringify({ s: true, d: ["ok"], session: "session-secret-1", host }), { headers: { "content-type": "application/json" } });

test("only https accurate.id hosts are accepted for the token", () => {
  assert.equal(normalizeHost("https://public.accurate.id/"), HOST);
  assert.equal(normalizeHost("https://h9f3n.pvt1.accurate.id"), "https://h9f3n.pvt1.accurate.id");
  for (const bad of [undefined, "", "http://public.accurate.id", "https://accurate.id.evil.com", "https://evil.com/accurate.id", "https://user:pw@public.accurate.id", "https://public.accurate.id:8443"]) assert.equal(normalizeHost(bad), null, String(bad));
  assert.equal(resolveBaseUrl({}), "https://host-not-set.accurate.id/accurate");
  assert.equal(resolveBaseUrl({ ACCURATE_HOST: HOST }), `${HOST}/accurate`);
});

test("the database is opened once and its session reused", async (context) => {
  const { run, fetchImpl, sessionCalls, restore } = runner(ENVIRONMENT, [{ body: { s: true, d: [] } }, { body: { s: true, d: [] } }], opened());
  context.after(restore);
  await run("list_customers", {}, { source: "tool" });
  await run("list_customers", {}, { source: "tool" });
  assert.equal(sessionCalls.length, 1);
  assert.equal(sessionCalls[0].url, "https://account.accurate.id/api/open-db.do?id=1156");
  assert.equal(sessionCalls[0].headers.authorization, "Bearer acc-token-value");
  assert.equal(fetchImpl.calls[1].headers["x-session-id"], "session-secret-1");
});

test("a database on another server is refused with the right ACCURATE_HOST in the message", async (context) => {
  const { run, fetchImpl, restore } = runner(ENVIRONMENT, [{ body: { s: true, d: [] } }], opened("https://zeus.accurate.id"));
  context.after(restore);
  await assert.rejects(run("list_customers", {}, { source: "tool" }), { kind: "invalid_input", message: /Set ACCURATE_HOST to https:\/\/zeus\.accurate\.id/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("a server address outside accurate.id is never trusted", async (context) => {
  const { run, restore } = runner(ENVIRONMENT, [{ body: { s: true, d: [] } }], opened("https://evil.example"));
  context.after(restore);
  await assert.rejects(run("list_customers", {}, { source: "tool" }), { kind: "api_error", message: /not an accurate\.id host/ });
});

test("a refused database says what to check and never prints the token", async (context) => {
  const { run, restore } = runner(ENVIRONMENT, [{ body: {} }], () => new Response(JSON.stringify({ s: false, d: ["Database tidak ditemukan acc-token-value"] }), { status: 400, headers: { "content-type": "application/json" } }));
  context.after(restore);
  await assert.rejects(run("list_customers", {}, { source: "tool" }), (error) => /ACCURATE_DATABASE_ID/.test(error.message) && !error.message.includes("acc-token-value"));
});

test("a missing database id is a clear auth_error before any request", async (context) => {
  const { run, sessionCalls, fetchImpl, restore } = runner({ ACCURATE_ACCESS_TOKEN: "t", ACCURATE_HOST: HOST }, [{ body: {} }], opened());
  context.after(restore);
  await assert.rejects(run("list_customers", {}, { source: "tool" }), { kind: "auth_error", message: /ACCURATE_DATABASE_ID.*list_databases/ });
  assert.equal(sessionCalls.length + fetchImpl.calls.length, 0);
});

test("list_databases works before a host or database is configured", async (context) => {
  const { run, fetchImpl, restore } = runner({ ACCURATE_ACCESS_TOKEN: "t" }, [{ body: { s: true, d: [{ id: 1156 }] } }], opened());
  context.after(restore);
  const result = await run("list_databases", {}, { source: "tool" });
  assert.deepEqual(result.data, [{ id: 1156 }]);
  assert.equal(fetchImpl.calls[0].url, "https://account.accurate.id/api/db-list.do");
  assert.equal(fetchImpl.calls[0].headers["x-session-id"], undefined);
});

test("ACCURATE's own failure message (s false) becomes the error", async (context) => {
  const { run, restore } = runner(ENVIRONMENT, [{ status: 200, body: { s: false, d: ["Pelanggan dengan nomor C.99 tidak ditemukan"] } }], opened());
  context.after(restore);
  await assert.rejects(run("get_customer", { number: "C.99" }, { source: "node" }), { message: /tidak ditemukan/ });
});

test("open_database returns a session, so only workflows may call it; writes need the opt-in", async (context) => {
  const { run, fetchImpl, restore } = runner(ENVIRONMENT, [{ body: {} }], opened());
  context.after(restore);
  const manifest = buildManifest(pluginDefinition);
  assert.ok(!manifest.tools.some((tool) => tool.name === "open_database"));
  assert.ok(manifest.nodes.some((node) => node.kind === "accurate.open_database"));
  await assert.rejects(run("open_database", { database_id: 1156 }, { source: "tool" }), { kind: "invalid_input" });
  await assert.rejects(run("create_sales_invoice", { customer_no: "C1", detail_items: [{ itemNo: "1", quantity: 1 }] }, { source: "tool" }), { message: /ACCURATE_TOOL_ALLOW_WRITE/ });
  assert.equal(fetchImpl.calls.length, 0);
  assert.deepEqual(manifest.tools.find((tool) => tool.name === "create_sales_invoice").effects, ["write"]);
});

test("no credential gives a message naming the ways to provide one", async (context) => {
  const { run, restore } = runner({ ACCURATE_HOST: HOST, ACCURATE_DATABASE_ID: "1" }, [{ body: {} }], opened());
  context.after(restore);
  await assert.rejects(run("list_customers", {}, { source: "tool" }), { kind: "auth_error", message: /ACCURATE_ACCESS_TOKEN.*ACCURATE_CLIENT_ID.*ACCURATE_REFRESH_TOKEN/ });
});

test("without ACCURATE_HOST a database call is refused with an explanation, before a session is opened", async (context) => {
  const { run, sessionCalls, fetchImpl, restore } = runner({ ACCURATE_ACCESS_TOKEN: "t", ACCURATE_DATABASE_ID: "1" }, [{ body: {} }], opened());
  context.after(restore);
  await assert.rejects(run("list_customers", {}, { source: "tool" }), { kind: "invalid_input", message: /ACCURATE_HOST.*open_database/ });
  assert.equal(sessionCalls.length + fetchImpl.calls.length, 0);
});
