import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildManifest, createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { pluginDefinition } from "../definition.mjs";

const publicResolver = async () => ["93.184.216.34"];
const REQUEST_ID = "fa5c8a0b0f492d768749333ad6fcc214c111e967";
const BASE = { DROPBOX_SIGN_API_KEY: "ds-api-key-value" };
const SIGNER = { name: "Jack", email_address: "jack@example.com" };

function runner(environment, responses = [{ body: { signature_request: { signature_request_id: REQUEST_ID } } }]) {
  const fetchImpl = createRecordingFetch(responses);
  return { fetchImpl, run: createOperationRunner(pluginDefinition, { ...BASE, ...environment }, { fetchImpl, resolveHostAddresses: publicResolver }) };
}

test("API key is Basic with the key as user name; an access token or a node token is a bearer token", async () => {
  const { run, fetchImpl } = runner({}, [{ body: { account: {} } }, { body: { account: {} } }, { body: { account: {} } }]);
  await run("get_account", {}, { source: "tool" });
  assert.equal(fetchImpl.calls[0].headers.authorization, `Basic ${Buffer.from("ds-api-key-value:").toString("base64")}`);
  await run("get_account", { access_token: "oauth-token" }, { source: "node" });
  assert.equal(fetchImpl.calls[1].headers.authorization, "Bearer oauth-token");
  const oauth = runner({ DROPBOX_SIGN_API_KEY: "", DROPBOX_SIGN_ACCESS_TOKEN: "env-oauth" }, [{ body: { account: {} } }]);
  await oauth.run("get_account", {}, { source: "tool" });
  assert.equal(oauth.fetchImpl.calls[0].headers.authorization, "Bearer env-oauth");
});

test("no credential names both ways to provide one, before any request", async () => {
  const { run, fetchImpl } = runner({ DROPBOX_SIGN_API_KEY: "" });
  await assert.rejects(run("get_account", {}, { source: "tool" }), { kind: "auth_error", message: /DROPBOX_SIGN_API_KEY.*DROPBOX_SIGN_ACCESS_TOKEN/ });
  assert.equal(fetchImpl.calls.length, 0);
});

test("the key never appears in errors, and Dropbox Sign's message and code map to plain kinds", async () => {
  const { run } = runner({}, [{ status: 401, body: { error: { error_msg: "Unauthorized ds-api-key-value", error_name: "unauthorized" } } }]);
  await assert.rejects(run("get_account", {}, { source: "tool" }), (error) => error.kind === "auth_error" && /Unauthorized/.test(error.message) && !error.message.includes("ds-api-key-value"));
  const bad = runner({}, [{ status: 400, body: { error: { error_msg: "Invalid email", error_name: "bad_request", error_path: "signers" } } }]);
  await assert.rejects(bad.run("get_signature_request", { signature_request_id: REQUEST_ID }, { source: "tool" }), { kind: "invalid_input", message: /Invalid email/ });
});

test("agents need the send opt-in first, then approved recipients; nodes need neither", async () => {
  const args = { template_ids: ["t1"], signers: [{ role: "Client", name: "Jack", email_address: "jack@example.com" }] };
  const { run, fetchImpl } = runner({}, [{ body: { signature_request: {} } }]);
  await assert.rejects(run("send_with_template", args, { source: "tool" }), { message: /DROPBOX_SIGN_TOOL_ALLOW_SEND/ });
  const noList = runner({ DROPBOX_SIGN_TOOL_ALLOW_SEND: "1" });
  await assert.rejects(noList.run("send_with_template", args, { source: "tool" }), { kind: "permission_denied", message: /DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST/ });
  const limited = runner({ DROPBOX_SIGN_TOOL_ALLOW_SEND: "1", DROPBOX_SIGN_TOOL_RECIPIENT_ALLOWLIST: "@example.com" }, [{ body: { signature_request: {} } }]);
  await assert.rejects(limited.run("send_with_template", { ...args, signers: [{ ...args.signers[0], email_address: "eve@evil.com" }] }, { source: "tool" }), { kind: "permission_denied", message: /eve@evil\.com/ });
  await assert.rejects(limited.run("send_with_template", { ...args, ccs: [{ role: "Manager", email_address: "x@evil.com" }] }, { source: "tool" }), { kind: "permission_denied", message: /x@evil\.com/ });
  await limited.run("send_with_template", args, { source: "tool" });
  assert.equal(limited.fetchImpl.calls.length, 1);
  await run("send_with_template", { ...args, signers: [{ ...args.signers[0], email_address: "anyone@evil.com" }] }, { source: "node" });
  assert.equal(fetchImpl.calls.length, 1);
});

test("signers: a name, a clean email and a role are required, and a PIN or phone number cannot be added", async () => {
  const { run } = runner({}, [{ body: {} }]);
  const send = (signers) => run("send_with_template", { template_ids: ["t1"], signers }, { source: "node" });
  await assert.rejects(send([{ role: "Client", name: "Jack", email_address: "nope" }]), { kind: "invalid_input", message: /signers\[0\]\.email_address/ });
  await assert.rejects(send([{ role: "Client", email_address: "jack@example.com" }]), { message: /name/ });
  await assert.rejects(send([{ name: "Jack", email_address: "jack@example.com" }]), { message: /role/ });
  await assert.rejects(send([{ role: "Client", name: "Jack", email_address: "jack@example.com", pin: "1234" }]), { message: /unknown field `pin`/ });
  await assert.rejects(send([]), { kind: "invalid_input" });
});

test("send_for_signature builds the form Dropbox Sign documents: files[0], signers[0][...], test_mode", async () => {
  const uploads = mkdtempSync(join(tmpdir(), "dbs-up-"));
  writeFileSync(join(uploads, "nda.pdf"), "%PDF-1.4 nda");
  const { run, fetchImpl } = runner({ DROPBOX_SIGN_UPLOAD_DIR: uploads });
  const result = await run("send_for_signature", { file_path: join(uploads, "nda.pdf"), signers: [{ ...SIGNER, order: 0 }, { name: "Ada", email_address: "ada@example.com", order: 1 }], request_title: "NDA", subject: "Please sign", message: "Thanks", use_text_tags: true, test_mode: true }, { source: "node" });
  assert.equal(result.data.signature_request_id, REQUEST_ID);
  const form = fetchImpl.calls[0].formData;
  assert.equal(fetchImpl.calls[0].url, "https://api.hellosign.com/v3/signature_request/send");
  assert.equal(form.get("files[0]").name, "nda.pdf");
  assert.equal(await form.get("files[0]").text(), "%PDF-1.4 nda");
  assert.deepEqual([form.get("signers[0][name]"), form.get("signers[0][email_address]"), form.get("signers[0][order]"), form.get("signers[1][email_address]"), form.get("signers[1][order]")], ["Jack", "jack@example.com", "0", "ada@example.com", "1"]);
  assert.deepEqual([form.get("title"), form.get("subject"), form.get("message"), form.get("use_text_tags"), form.get("test_mode")], ["NDA", "Please sign", "Thanks", "true", "true"]);
});

test("a real request is the default only when test_mode is explicitly false; omitted means false, and it is sent as such", async () => {
  const uploads = mkdtempSync(join(tmpdir(), "dbs-up-"));
  writeFileSync(join(uploads, "a.pdf"), "%PDF");
  const { run, fetchImpl } = runner({ DROPBOX_SIGN_UPLOAD_DIR: uploads });
  await run("send_for_signature", { file_path: join(uploads, "a.pdf"), signers: [SIGNER] }, { source: "node" });
  assert.equal(fetchImpl.calls[0].formData.get("test_mode"), "false");
});

test("the file must be inside the upload directory and a regular file; relative paths and other schemes are refused", async () => {
  const uploads = mkdtempSync(join(tmpdir(), "dbs-up-"));
  const outside = mkdtempSync(join(tmpdir(), "dbs-out-"));
  writeFileSync(join(outside, "secret.pdf"), "%PDF-secret");
  symlinkSync(join(outside, "secret.pdf"), join(uploads, "link.pdf"));
  const { run, fetchImpl } = runner({ DROPBOX_SIGN_UPLOAD_DIR: uploads });
  const send = (file_path) => run("send_for_signature", { file_path, signers: [SIGNER] }, { source: "node" });
  await assert.rejects(send(join(outside, "secret.pdf")), { message: /outside DROPBOX_SIGN_UPLOAD_DIR/ });
  await assert.rejects(send(join(uploads, "link.pdf")), { message: /outside DROPBOX_SIGN_UPLOAD_DIR/ });
  await assert.rejects(send("relative.pdf"), { message: /absolute path/ });
  await assert.rejects(send("file:///etc/passwd"), { kind: "invalid_input" });
  await assert.rejects(send(uploads), { message: /regular file|does not exist|outside/ });
  assert.equal(fetchImpl.calls.length, 0);
  const none = runner({}, [{ body: {} }]);
  await assert.rejects(none.run("send_for_signature", { file_path: join(uploads, "a.pdf"), signers: [SIGNER] }, { source: "node" }), { message: /local files are disabled/ });
});

test("an unknown outcome of a send is not retried and says how to check", async () => {
  const uploads = mkdtempSync(join(tmpdir(), "dbs-up-"));
  writeFileSync(join(uploads, "a.pdf"), "%PDF");
  const { run, fetchImpl } = runner({ DROPBOX_SIGN_UPLOAD_DIR: uploads }, [{ status: 503, body: {} }, { body: { signature_request: {} } }]);
  await assert.rejects(run("send_for_signature", { file_path: join(uploads, "a.pdf"), signers: [SIGNER] }, { source: "node" }), (error) => error.retryable === false && /outcome unknown/.test(error.message) && /To check: list_signature_requests/.test(error.message));
  assert.equal(fetchImpl.calls.length, 1);
});

test("a signed document is saved in the download directory; without it nothing is saved", async () => {
  const downloads = mkdtempSync(join(tmpdir(), "dbs-dl-"));
  const fetchImpl = async () => new Response("%PDF-1.7 signed", { headers: { "content-type": "application/pdf" } });
  const run = createOperationRunner(pluginDefinition, { ...BASE, DROPBOX_SIGN_DOWNLOAD_DIR: downloads }, { fetchImpl, resolveHostAddresses: publicResolver });
  const result = await run("download_files", { signature_request_id: REQUEST_ID }, { source: "tool" });
  assert.equal(readFileSync(result.data.path, "utf8"), "%PDF-1.7 signed");
  const refused = createOperationRunner(pluginDefinition, BASE, { fetchImpl, resolveHostAddresses: publicResolver });
  await assert.rejects(refused("download_files", { signature_request_id: REQUEST_ID }, { source: "tool" }), { message: /DROPBOX_SIGN_DOWNLOAD_DIR/ });
});

test("cancelling needs its own opt-in; effects, ids and the closed surface", async () => {
  const { run, fetchImpl } = runner({ DROPBOX_SIGN_TOOL_ALLOW_SEND: "1" }, [{ body: {} }]);
  await assert.rejects(run("cancel_signature_request", { signature_request_id: REQUEST_ID }, { source: "tool" }), { message: /DROPBOX_SIGN_TOOL_ALLOW_CANCEL/ });
  await assert.rejects(run("get_signature_request", { signature_request_id: ".." }, { source: "tool" }), { kind: "invalid_input" });
  assert.equal(fetchImpl.calls.length, 0);
  const manifest = buildManifest(pluginDefinition);
  const effects = Object.fromEntries(manifest.tools.map((tool) => [tool.name, tool.effects]));
  assert.deepEqual(effects.cancel_signature_request, ["write", "send"]);
  assert.deepEqual(effects.send_for_signature, ["write", "send"]);
  assert.deepEqual(effects.list_signature_requests, ["read"]);
  assert.ok(!manifest.tools.some((tool) => /remind|remove|embedded|api_request/.test(tool.name)));
  assert.equal(manifest.version, "1.0.0-beta.1");
});
