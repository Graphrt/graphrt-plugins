import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, createVerify, generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { buildAssertion, clearJwtTokenCache, readPrivateKey } from "../lib/jwt-token.mjs";
import { pluginDefinition, resolveBaseUrl } from "../definition.mjs";

const publicResolver = async () => ["93.184.216.34"];
const ACCOUNT = "11111111-2222-3333-4444-555555555555";
const ENVELOPE = "93be49ab-afa8-4a2c-9b4c-f752070d71ec";
const BASE = { DOCUSIGN_BASE_URI: "https://demo.docusign.net", DOCUSIGN_ACCOUNT_ID: ACCOUNT, DOCUSIGN_ACCESS_TOKEN: "ds-token-value" };
const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

function runner(environment, responses = [{ body: { envelopes: [], totalSetSize: "0" } }]) {
  const fetchImpl = createRecordingFetch(responses);
  return { fetchImpl, run: createOperationRunner(pluginDefinition, { ...BASE, ...environment }, { fetchImpl, resolveHostAddresses: publicResolver }) };
}

test("base URL: only https DocuSign hosts with an account id", () => {
  assert.equal(resolveBaseUrl(BASE), `https://demo.docusign.net/restapi/v2.1/accounts/${ACCOUNT}`);
  assert.equal(resolveBaseUrl({ ...BASE, DOCUSIGN_BASE_URI: "https://na3.docusign.net/restapi" }), `https://na3.docusign.net/restapi/v2.1/accounts/${ACCOUNT}`);
  for (const bad of [undefined, "", "http://demo.docusign.net", "https://evil.com", "https://docusign.net.evil.com", "https://user:pw@demo.docusign.net", "https://demo.docusign.net:8443"]) assert.throws(() => resolveBaseUrl({ ...BASE, DOCUSIGN_BASE_URI: bad }), /DOCUSIGN_BASE_URI/, String(bad));
  assert.throws(() => resolveBaseUrl({ ...BASE, DOCUSIGN_ACCOUNT_ID: "../x" }), /DOCUSIGN_ACCOUNT_ID/);
});

test("the JWT assertion is RS256 with the documented claims and verifies with the public key", () => {
  const assertion = buildAssertion({ integrationKey: "ik-1", userId: "user-guid", privateKey, authHost: "account-d.docusign.com", now: 1_800_000_000_000 });
  const [header, claims, signature] = assertion.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url")), { alg: "RS256", typ: "JWT" });
  assert.deepEqual(JSON.parse(Buffer.from(claims, "base64url")), { iss: "ik-1", sub: "user-guid", aud: "account-d.docusign.com", iat: 1_800_000_000, exp: 1_800_000_600, scope: "signature impersonation" });
  assert.ok(createVerify("RSA-SHA256").update(`${header}.${claims}`).verify(createPublicKey(publicKey), Buffer.from(signature, "base64url")));
});

test("the private key may be PEM with \\n, or base64; anything else is refused", () => {
  assert.equal(readPrivateKey(privateKey.replace(/\n/g, "\\n")), privateKey.trim());
  assert.equal(readPrivateKey(Buffer.from(privateKey).toString("base64")), privateKey.trim());
  assert.throws(() => readPrivateKey("not a key"), { kind: "auth_error", message: /PEM/ });
});

test("JWT login: one token request on the demo account server, reused, never printing the key", async (context) => {
  clearJwtTokenCache();
  const tokenCalls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    tokenCalls.push({ url: String(url), body: new URLSearchParams(init.body) });
    return new Response(JSON.stringify({ access_token: "jwt-access-token", token_type: "Bearer", expires_in: 3600 }), { headers: { "content-type": "application/json" } });
  };
  context.after(() => {
    globalThis.fetch = realFetch;
    clearJwtTokenCache();
  });
  const { run, fetchImpl } = runner({ DOCUSIGN_ACCESS_TOKEN: "", DOCUSIGN_INTEGRATION_KEY: "ik-1", DOCUSIGN_USER_ID: "user-guid", DOCUSIGN_PRIVATE_KEY: privateKey }, [{ body: { envelopes: [] } }, { body: { envelopes: [] } }]);
  await run("list_envelopes", { from_date: "2026-12-01" }, { source: "tool" });
  await run("list_envelopes", { from_date: "2026-12-01" }, { source: "tool" });
  assert.equal(tokenCalls.length, 1);
  assert.equal(tokenCalls[0].url, "https://account-d.docusign.com/oauth/token");
  assert.equal(tokenCalls[0].body.get("grant_type"), "urn:ietf:params:oauth:grant-type:jwt-bearer");
  assert.equal(tokenCalls[0].body.get("assertion").split(".").length, 3);
  assert.equal(fetchImpl.calls[1].headers.authorization, "Bearer jwt-access-token");
});

test("a production account uses account.docusign.com", async (context) => {
  clearJwtTokenCache();
  const urls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url) => (urls.push(String(url)), new Response(JSON.stringify({ access_token: "t", expires_in: 3600 }), { headers: { "content-type": "application/json" } }));
  context.after(() => {
    globalThis.fetch = realFetch;
    clearJwtTokenCache();
  });
  const { run } = runner({ DOCUSIGN_BASE_URI: "https://na3.docusign.net", DOCUSIGN_ACCESS_TOKEN: "", DOCUSIGN_INTEGRATION_KEY: "ik", DOCUSIGN_USER_ID: "u", DOCUSIGN_PRIVATE_KEY: privateKey });
  await run("list_envelopes", { from_date: "2026-12-01" }, { source: "tool" });
  assert.equal(urls[0], "https://account.docusign.com/oauth/token");
});

test("missing consent is explained, and the key is not in the message", async (context) => {
  clearJwtTokenCache();
  const realFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: "consent_required" }), { status: 400, headers: { "content-type": "application/json" } });
  context.after(() => {
    globalThis.fetch = realFetch;
    clearJwtTokenCache();
  });
  const { run } = runner({ DOCUSIGN_ACCESS_TOKEN: "", DOCUSIGN_INTEGRATION_KEY: "ik", DOCUSIGN_USER_ID: "u", DOCUSIGN_PRIVATE_KEY: privateKey });
  await assert.rejects(run("list_envelopes", { from_date: "2026-12-01" }, { source: "tool" }), (error) => error.kind === "auth_error" && /consent/.test(error.message) && /oauth\/auth/.test(error.message) && !error.message.includes("BEGIN"));
});

test("no credential at all names every way to give one", async () => {
  const { run, fetchImpl } = runner({ DOCUSIGN_ACCESS_TOKEN: "" });
  await assert.rejects(run("list_envelopes", { from_date: "2026-12-01" }, { source: "tool" }), { kind: "auth_error", message: /DOCUSIGN_ACCESS_TOKEN.*DOCUSIGN_INTEGRATION_KEY.*DOCUSIGN_PRIVATE_KEY/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("agents need the send opt-in first, then approved recipients; nodes need neither", async () => {
  const roles = [{ roleName: "Signer", name: "Ada", email: "ada@example.com" }];
  const { run, fetchImpl } = runner({}, [{ body: { envelopeId: ENVELOPE } }, { body: { envelopeId: ENVELOPE } }, { body: { envelopeId: ENVELOPE } }]);
  await assert.rejects(run("send_envelope_from_template", { template_id: "t", template_roles: roles }, { source: "tool" }), { message: /DOCUSIGN_TOOL_ALLOW_SEND/ });
  const allowedSend = runner({ DOCUSIGN_TOOL_ALLOW_SEND: "1" });
  await assert.rejects(allowedSend.run("send_envelope_from_template", { template_id: "t", template_roles: roles }, { source: "tool" }), { kind: "permission_denied", message: /DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST/ });
  const limited = runner({ DOCUSIGN_TOOL_ALLOW_SEND: "1", DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST: "@example.com" }, [{ body: { envelopeId: ENVELOPE } }]);
  await assert.rejects(limited.run("send_envelope_from_template", { template_id: "t", template_roles: [{ ...roles[0], email: "eve@evil.com" }] }, { source: "tool" }), { kind: "permission_denied", message: /eve@evil\.com/ });
  await limited.run("send_envelope_from_template", { template_id: "t", template_roles: roles }, { source: "tool" });
  assert.equal(limited.fetchImpl.calls.length, 1);
  await run("send_envelope_from_template", { template_id: "t", template_roles: [{ ...roles[0], email: "anyone@evil.com" }] }, { source: "node" });
  assert.equal(fetchImpl.calls.length, 1);
});

test("signers and roles are validated with plain messages", async () => {
  const { run } = runner({}, [{ body: {} }]);
  await assert.rejects(run("send_envelope_from_template", { template_id: "t", template_roles: [{ name: "Ada", email: "not-an-email", roleName: "Signer" }] }, { source: "node" }), { kind: "invalid_input", message: /template_roles\[0\]\.email/ });
  await assert.rejects(run("send_envelope_from_template", { template_id: "t", template_roles: [{ name: "Ada", email: "ada@example.com" }] }, { source: "node" }), { message: /roleName/ });
  await assert.rejects(run("send_envelope_from_template", { template_id: "t", template_roles: [{ email: "ada@example.com", roleName: "Signer" }] }, { source: "node" }), { message: /name/ });
});

test("files must be inside the upload directory, regular, and a signable type; web addresses are refused", async () => {
  const uploads = mkdtempSync(join(tmpdir(), "ds-up-"));
  const outside = mkdtempSync(join(tmpdir(), "ds-out-"));
  writeFileSync(join(uploads, "ok.pdf"), "%PDF-1.4");
  writeFileSync(join(uploads, "run.exe"), "MZ");
  writeFileSync(join(outside, "secret.pdf"), "%PDF-secret");
  symlinkSync(join(outside, "secret.pdf"), join(uploads, "link.pdf"));
  const { run, fetchImpl } = runner({ DOCUSIGN_UPLOAD_DIR: uploads }, [{ body: { envelopeId: ENVELOPE } }]);
  const send = (files) => run("send_envelope_from_file", { files, signers: [{ name: "Ada", email: "ada@example.com" }], email_subject: "Sign" }, { source: "node" });
  await assert.rejects(send([join(outside, "secret.pdf")]), { message: /outside DOCUSIGN_UPLOAD_DIR/ });
  await assert.rejects(send([join(uploads, "link.pdf")]), { message: /outside DOCUSIGN_UPLOAD_DIR/ });
  await assert.rejects(send([join(uploads, "run.exe")]), { message: /cannot sign/ });
  await assert.rejects(send(["https://example.com/a.pdf"]), { message: /not a web address/ });
  await assert.rejects(send(["relative.pdf"]), { message: /absolute path/ });
  assert.equal(fetchImpl.calls.length, 0);
  await send([join(uploads, "ok.pdf")]);
  assert.equal(fetchImpl.calls[0].json.documents[0].name, "ok.pdf");
  const none = runner({}, [{ body: {} }]);
  await assert.rejects(none.run("send_envelope_from_file", { files: [join(uploads, "ok.pdf")], signers: [{ name: "Ada", email: "ada@example.com" }], email_subject: "Sign" }, { source: "node" }), { message: /local files are disabled/ });
});

test("a signed document is saved as a file in the download directory", async () => {
  const downloads = mkdtempSync(join(tmpdir(), "ds-dl-"));
  const fetchImpl = async () => new Response("%PDF-1.7 signed", { headers: { "content-type": "application/pdf" } });
  const run = createOperationRunner(pluginDefinition, { ...BASE, DOCUSIGN_DOWNLOAD_DIR: downloads }, { fetchImpl, resolveHostAddresses: publicResolver });
  const result = await run("download_document", { envelope_id: ENVELOPE, document_id: "combined" }, { source: "tool" });
  assert.equal(readFileSync(result.data.path, "utf8"), "%PDF-1.7 signed");
  assert.ok(result.data.path.startsWith(downloads));
  const refused = createOperationRunner(pluginDefinition, BASE, { fetchImpl, resolveHostAddresses: publicResolver });
  await assert.rejects(refused("download_document", { envelope_id: ENVELOPE, document_id: "combined" }, { source: "tool" }), { message: /DOCUSIGN_DOWNLOAD_DIR/ });
});

test("voiding needs its own opt-in, a reason, and carries the send effect; ids cannot escape the path", async () => {
  const { run, fetchImpl } = runner({ DOCUSIGN_TOOL_ALLOW_SEND: "1" }, [{ body: {} }]);
  await assert.rejects(run("void_envelope", { envelope_id: ENVELOPE, reason: "Wrong version" }, { source: "tool" }), { message: /DOCUSIGN_TOOL_ALLOW_VOID/ });
  await assert.rejects(run("void_envelope", { envelope_id: ENVELOPE }, { source: "node" }), { kind: "invalid_input", message: /reason/ });
  await assert.rejects(run("get_envelope", { envelope_id: ".." }, { source: "tool" }), { kind: "invalid_input" });
  assert.equal(fetchImpl.calls.length, 0);
  const effects = Object.fromEntries(buildManifest(pluginDefinition).tools.map((tool) => [tool.name, tool.effects]));
  assert.deepEqual(effects.void_envelope, ["write", "send"]);
  assert.deepEqual(effects.send_envelope_from_file, ["write", "send"]);
  assert.deepEqual(effects.list_envelopes, ["read"]);
  assert.ok(!buildManifest(pluginDefinition).tools.some((tool) => tool.name === "api_request"));
});

test("DocuSign's error code and message come through, and a send is never retried after an unknown outcome", async () => {
  const notFound = runner({}, [{ status: 404, body: { errorCode: "ENVELOPE_DOES_NOT_EXIST", message: "The envelope does not exist." } }]);
  await assert.rejects(notFound.run("get_envelope", { envelope_id: ENVELOPE }, { source: "tool" }), { kind: "not_found", message: /does not exist/ });
  const failing = runner({ DOCUSIGN_TOOL_ALLOW_SEND: "1", DOCUSIGN_TOOL_RECIPIENT_ALLOWLIST: "*" }, [{ status: 503, body: { message: "busy" } }, { body: { envelopeId: ENVELOPE } }]);
  await assert.rejects(failing.run("send_envelope_from_template", { template_id: "t", template_roles: [{ roleName: "Signer", name: "Ada", email: "ada@example.com" }] }, { source: "tool" }), /outcome unknown/);
  assert.equal(failing.fetchImpl.calls.length, 1);
});
