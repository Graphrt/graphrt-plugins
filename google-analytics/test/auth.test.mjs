import { test, afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createRecordingFetch } from "../lib/shared/testing.mjs";
import { clearCachedAccessTokens } from "../lib/google-auth.mjs";
import { pluginDefinition } from "../definition.mjs";

const TOKEN_URL = "https://oauth2.googleapis.com/token";
const REFRESH_ENV = { GOOGLE_REFRESH_TOKEN: "1//fake-refresh-token", GOOGLE_CLIENT_ID: "fake-client.apps.example", GOOGLE_CLIENT_SECRET: "fake-client-secret" };
const SUMMARIES = { body: { accountSummaries: [] } };

// The custom auth hook calls the token endpoint with the global fetch (not the injected one), so the tests route
// every request through one recording fake and never reach the network.
const realFetch = globalThis.fetch;
beforeEach(() => clearCachedAccessTokens());
afterEach(() => {
  globalThis.fetch = realFetch;
  clearCachedAccessTokens();
});

async function run(environment, operationName, args, responses, { source = "node" } = {}) {
  const recordingFetch = createRecordingFetch(responses);
  globalThis.fetch = recordingFetch;
  const runOperation = createOperationRunner(pluginDefinition, environment, { fetchImpl: recordingFetch });
  const outcome = await runOperation(operationName, args, { source }).then((output) => ({ output }), (error) => ({ error }));
  return { ...outcome, calls: recordingFetch.calls };
}

test("without any Google credential the error names every option and no request is made", async () => {
  const { error, calls } = await run({}, "list_account_summaries", {}, [SUMMARIES]);
  assert.equal(error?.kind, "auth_error");
  assert.match(error.message, /GOOGLE_REFRESH_TOKEN/);
  assert.match(error.message, /GOOGLE_SERVICE_ACCOUNT_JSON/);
  assert.equal(calls.length, 0);
});

test("an incomplete refresh trio names the missing variables", async () => {
  const { error } = await run({ GOOGLE_REFRESH_TOKEN: "1//fake-refresh-token" }, "list_account_summaries", {}, []);
  assert.equal(error?.kind, "auth_error");
  assert.match(error.message, /missing GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET/);
});

test("the refresh trio is exchanged at Google's token endpoint with the read-only flow, then the API gets the bearer", async () => {
  const { output, error, calls } = await run(REFRESH_ENV, "list_account_summaries", {}, [{ body: { access_token: "ya29.fresh", expires_in: 3600 } }, SUMMARIES]);
  if (error) throw error;
  assert.deepEqual(output.data, []);
  assert.equal(calls[0].url, TOKEN_URL);
  assert.equal(calls[0].form.grant_type, "refresh_token");
  assert.equal(calls[0].form.refresh_token, REFRESH_ENV.GOOGLE_REFRESH_TOKEN);
  assert.equal(calls[1].headers.authorization, "Bearer ya29.fresh");
});

test("a grant is preferred over a static GOOGLE_ACCESS_TOKEN, and the grant token is cached across runs", async () => {
  const environment = { ...REFRESH_ENV, GOOGLE_ACCESS_TOKEN: "ya29.static-old" };
  const first = await run(environment, "list_account_summaries", {}, [{ body: { access_token: "ya29.fresh", expires_in: 3600 } }, SUMMARIES]);
  assert.equal(first.calls[1].headers.authorization, "Bearer ya29.fresh");
  const second = await run(environment, "list_account_summaries", {}, [SUMMARIES]);
  assert.equal(second.calls.length, 1, "no second token request");
  assert.equal(second.calls[0].headers.authorization, "Bearer ya29.fresh");
});

test("a node access_token is used as-is without touching the token endpoint", async () => {
  const recordingFetch = createRecordingFetch([SUMMARIES]);
  globalThis.fetch = recordingFetch;
  const runOperation = createOperationRunner(pluginDefinition, REFRESH_ENV, { fetchImpl: recordingFetch });
  await runOperation("list_account_summaries", { access_token: "ya29.node-token" }, { source: "node" });
  assert.equal(recordingFetch.calls.length, 1);
  assert.equal(recordingFetch.calls[0].headers.authorization, "Bearer ya29.node-token");
});

test("a rejected refresh token is auth_error and no secret reaches the message", async () => {
  const rejection = { status: 400, body: { error: "invalid_grant", error_description: `Token has been expired or revoked: ${REFRESH_ENV.GOOGLE_REFRESH_TOKEN} ${REFRESH_ENV.GOOGLE_CLIENT_SECRET}` } };
  const { error, calls } = await run(REFRESH_ENV, "list_account_summaries", {}, [rejection]);
  assert.equal(error?.kind, "auth_error");
  assert.match(error.message, /invalid_grant/);
  assert.doesNotMatch(error.message, /fake-refresh-token|fake-client-secret/);
  assert.equal(calls.length, 1, "the API is never called");
});

test("a 401 from the API is an auth_error with Google's explanation", async () => {
  const unauthenticated = { status: 401, body: { error: { code: 401, message: "Request had invalid authentication credentials.", status: "UNAUTHENTICATED" } } };
  const { error } = await run({ GOOGLE_ACCESS_TOKEN: "ya29.expired-token" }, "get_property", { property_id: "123456789" }, [unauthenticated]);
  assert.equal(error?.kind, "auth_error");
  assert.match(error.message, /invalid authentication credentials/);
  assert.doesNotMatch(error.message, /expired-token/);
});

test("a service account signs a JWT for the read-only scope and the key never appears in errors", async () => {
  const directory = await mkdtemp(join(tmpdir(), "ga-key-"));
  try {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const pem = privateKey.export({ type: "pkcs8", format: "pem" });
    const keyPath = join(directory, "key.json");
    await writeFile(keyPath, JSON.stringify({ type: "service_account", client_email: "reader@project.iam.example", private_key: pem, private_key_id: "kid1" }));
    const { error, calls } = await run({ GOOGLE_SERVICE_ACCOUNT_JSON: keyPath }, "list_account_summaries", {}, [{ body: { access_token: "ya29.sa", expires_in: 3600 } }, SUMMARIES]);
    if (error) throw error;
    assert.equal(calls[0].url, TOKEN_URL);
    assert.equal(calls[0].form.grant_type, "urn:ietf:params:oauth:grant-type:jwt-bearer");
    const claims = JSON.parse(Buffer.from(calls[0].form.assertion.split(".")[1], "base64url").toString());
    assert.equal(claims.scope, "https://www.googleapis.com/auth/analytics.readonly");
    assert.equal(claims.iss, "reader@project.iam.example");
    assert.equal(calls[1].headers.authorization, "Bearer ya29.sa");

    const brokenPath = join(directory, "broken.json");
    await writeFile(brokenPath, `{"private_key": "${pem.replaceAll("\n", "\\n")}"`);
    const broken = await run({ GOOGLE_SERVICE_ACCOUNT_JSON: brokenPath }, "list_account_summaries", {}, []);
    assert.equal(broken.error?.kind, "auth_error");
    assert.doesNotMatch(broken.error.message, /BEGIN PRIVATE KEY/);
    assert.equal(broken.calls.length, 0);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a quota error (429 RESOURCE_EXHAUSTED) is rate_limited and not retried forever", async () => {
  const exhausted = { status: 429, body: { error: { code: 429, message: "Exhausted property tokens for a project per hour", status: "RESOURCE_EXHAUSTED" } } };
  const { error, calls } = await run({ GOOGLE_ACCESS_TOKEN: "ya29.token-1" }, "run_report", { property_id: "123456789", metrics: ["sessions"] }, Array(6).fill(exhausted));
  assert.equal(error?.kind, "rate_limited");
  assert.ok(calls.length <= 5, `made ${calls.length} calls`);
});
