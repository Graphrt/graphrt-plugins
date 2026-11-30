import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  buildAuthorizationUrl, createPkcePair, exchangeGoogleCode, exchangeMetaCode, exchangeTikTokCode, readGoogleClient, readGraphVersion,
  readMetaApp, readTikTokClient, refreshGoogleToken, refreshTikTokToken,
} from "../lib/social-oauth.mjs";
import { createFakeFetch, NOW, withSocialFolder } from "./social-test-helpers.mjs";

const now = () => NOW;
const GOOGLE_CLIENT = { clientId: "test-client.apps.example", clientSecret: "test-google-secret" };
const TIKTOK_CLIENT = { clientKey: "test-tiktok-key", clientSecret: "test-tiktok-secret" };

test("PKCE: a 64-character verifier; S256 challenge as base64url (Google) or hex (TikTok desktop)", () => {
  const google = createPkcePair("base64url");
  assert.match(google.verifier, /^[A-Za-z0-9_-]{64}$/);
  assert.equal(google.challenge, createHash("sha256").update(google.verifier).digest("base64url"));
  const tiktok = createPkcePair("hex");
  assert.equal(tiktok.challenge, createHash("sha256").update(tiktok.verifier).digest("hex"));
  assert.notEqual(createPkcePair().verifier, createPkcePair().verifier);
});

test("consent URLs carry exactly the documented parameters", () => {
  const google = new URL(buildAuthorizationUrl("youtube", { clientId: "cid", redirectUri: "http://127.0.0.1:5000/", state: "s1", codeChallenge: "ch" }));
  assert.equal(google.origin + google.pathname, "https://accounts.google.com/o/oauth2/v2/auth");
  assert.deepEqual(Object.fromEntries(google.searchParams), {
    client_id: "cid", redirect_uri: "http://127.0.0.1:5000/", response_type: "code",
    scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly",
    access_type: "offline", prompt: "consent", include_granted_scopes: "true", state: "s1", code_challenge: "ch", code_challenge_method: "S256",
  });
  const tiktok = new URL(buildAuthorizationUrl("tiktok", { clientId: "ck", redirectUri: "http://127.0.0.1:8766/callback/", state: "s2", codeChallenge: "hex" }));
  assert.equal(tiktok.origin + tiktok.pathname, "https://www.tiktok.com/v2/auth/authorize/");
  assert.deepEqual(Object.fromEntries(tiktok.searchParams), {
    client_key: "ck", scope: "user.info.basic,video.upload,video.publish", response_type: "code", redirect_uri: "http://127.0.0.1:8766/callback/", state: "s2", code_challenge: "hex", code_challenge_method: "S256",
  });
  const meta = new URL(buildAuthorizationUrl("instagram", { clientId: "1234", redirectUri: "http://localhost:8767/callback/", state: "s3", graphVersion: "v27.0" }));
  assert.equal(meta.origin + meta.pathname, "https://www.facebook.com/v27.0/dialog/oauth");
  assert.equal(meta.searchParams.get("scope"), "instagram_basic,instagram_content_publish,pages_show_list,pages_read_engagement");
  const business = new URL(buildAuthorizationUrl("instagram", { clientId: "1234", redirectUri: "http://localhost:8767/callback/", state: "s3", configId: "cfg-9" }));
  assert.deepEqual([business.searchParams.get("config_id"), business.searchParams.has("scope")], ["cfg-9", false]);
});

test("app credentials: the Google Desktop client JSON, the TikTok secret from a file, the Meta app id", async () => {
  await withSocialFolder(async ({ environment, folder }) => {
    assert.deepEqual(await readGoogleClient(environment), GOOGLE_CLIENT);
    assert.deepEqual(await readTikTokClient(environment), TIKTOK_CLIENT);
    await assert.rejects(readGoogleClient({}), (error) => error.kind === "setup_required" && /SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE/.test(error.message));
    await assert.rejects(readGoogleClient({ SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE: join(folder, "missing.json") }), /cannot be read \(ENOENT\)/);
    await writeFile(join(folder, "bad.json"), JSON.stringify({ installed: { client_id: "x" } }));
    await assert.rejects(readGoogleClient({ SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE: join(folder, "bad.json") }), /without installed.client_id and client_secret/);
    await assert.rejects(readTikTokClient({ SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY: "k" }), /No TikTok client secret/);
    assert.deepEqual(await readMetaApp({ SOCIAL_PUBLISHER_META_APP_ID: "1234", SOCIAL_PUBLISHER_META_APP_SECRET: "test-meta-secret" }), { appId: "1234", appSecret: "test-meta-secret", configId: null });
    await assert.rejects(readMetaApp({ SOCIAL_PUBLISHER_META_APP_ID: "abc" }), { kind: "setup_required" });
    assert.equal(readGraphVersion({}), "v27.0");
    assert.throws(() => readGraphVersion({ SOCIAL_PUBLISHER_META_GRAPH_VERSION: "27" }), { kind: "invalid_input" });
  });
});

test("Google: the code exchange sends the PKCE verifier; a refresh keeps the refresh token", async () => {
  const fetchImpl = createFakeFetch([
    { match: (call) => call.form?.grant_type === "authorization_code", reply: () => ({ json: { access_token: "yt-a", expires_in: 3599, refresh_token: "yt-r", scope: "s", token_type: "Bearer" } }) },
    { match: (call) => call.form?.grant_type === "refresh_token", reply: () => ({ json: { access_token: "yt-a2", expires_in: 3599 } }) },
  ]);
  const tokens = await exchangeGoogleCode({ client: GOOGLE_CLIENT, code: "the-code", redirectUri: "http://127.0.0.1:5000/", codeVerifier: "verifier-1", fetchImpl, now });
  assert.deepEqual(fetchImpl.calls[0].form, { code: "the-code", client_id: GOOGLE_CLIENT.clientId, client_secret: GOOGLE_CLIENT.clientSecret, redirect_uri: "http://127.0.0.1:5000/", grant_type: "authorization_code", code_verifier: "verifier-1" });
  assert.equal(fetchImpl.calls[0].url, "https://oauth2.googleapis.com/token");
  assert.deepEqual(tokens, { accessToken: "yt-a", accessTokenExpiresAt: new Date(NOW + 3599000).toISOString(), refreshToken: "yt-r", refreshTokenExpiresAt: null, scope: "s", openId: null });
  const refreshed = await refreshGoogleToken({ client: GOOGLE_CLIENT, refreshToken: "yt-r", fetchImpl, now });
  assert.deepEqual([refreshed.accessToken, refreshed.refreshToken], ["yt-a2", "yt-r"]);
});

test("Google: an expired or revoked refresh token is an auth_error that explains Testing mode; no secret leaks", async () => {
  const fetchImpl = createFakeFetch([{ match: () => true, reply: () => ({ status: 400, json: { error: "invalid_grant", error_description: "Token has been expired or revoked. yt-r-secret" } }) }]);
  await assert.rejects(refreshGoogleToken({ client: GOOGLE_CLIENT, refreshToken: "yt-r-secret", fetchImpl, now }), (error) =>
    error.kind === "auth_error" && /connect command for youtube again/.test(error.message) && /7 days/.test(error.message) && !error.message.includes("yt-r-secret"));
  const badClient = createFakeFetch([{ match: () => true, reply: () => ({ status: 401, json: { error: "invalid_client", error_description: "The OAuth client was not found." } }) }]);
  await assert.rejects(refreshGoogleToken({ client: GOOGLE_CLIENT, refreshToken: "r", fetchImpl: badClient, now }), { kind: "setup_required" });
  const noRefresh = createFakeFetch([{ match: () => true, reply: () => ({ json: { access_token: "a", expires_in: 3600 } }) }]);
  await assert.rejects(exchangeGoogleCode({ client: GOOGLE_CLIENT, code: "c", redirectUri: "r", codeVerifier: "v", fetchImpl: noRefresh, now }), /no refresh token/);
  const down = createFakeFetch([{ match: () => true, reply: () => new TypeError("fetch failed") }]);
  await assert.rejects(refreshGoogleToken({ client: GOOGLE_CLIENT, refreshToken: "r", fetchImpl: down, now }), { kind: "network_error", retryable: true });
});

test("TikTok: exchange and refresh; the rotated refresh token replaces the old one; an error inside HTTP 200 is caught", async () => {
  const fetchImpl = createFakeFetch([
    { match: (call) => call.form?.grant_type === "authorization_code", reply: () => ({ json: { access_token: "tt-a", expires_in: 7200, refresh_token: "tt-r", refresh_expires_in: 15552000, open_id: "open-1", scope: "video.upload", token_type: "Bearer" } }) },
    { match: (call) => call.form?.grant_type === "refresh_token", reply: () => ({ json: { access_token: "tt-a2", expires_in: 7200, refresh_token: "tt-r2", refresh_expires_in: 15552000 } }) },
  ]);
  const tokens = await exchangeTikTokCode({ client: TIKTOK_CLIENT, code: "c", redirectUri: "http://127.0.0.1:8766/callback/", codeVerifier: "v", fetchImpl, now });
  assert.equal(fetchImpl.calls[0].url, "https://open.tiktokapis.com/v2/oauth/token/");
  assert.deepEqual(fetchImpl.calls[0].form, { client_key: "test-tiktok-key", client_secret: "test-tiktok-secret", code: "c", grant_type: "authorization_code", redirect_uri: "http://127.0.0.1:8766/callback/", code_verifier: "v" });
  assert.deepEqual([tokens.openId, tokens.refreshTokenExpiresAt], ["open-1", new Date(NOW + 15552000000).toISOString()]);
  const refreshed = await refreshTikTokToken({ client: TIKTOK_CLIENT, refreshToken: "tt-r", fetchImpl, now });
  assert.deepEqual(fetchImpl.calls[1].form, { client_key: "test-tiktok-key", client_secret: "test-tiktok-secret", grant_type: "refresh_token", refresh_token: "tt-r" });
  assert.equal(refreshed.refreshToken, "tt-r2");
  const inBody = createFakeFetch([{ match: () => true, reply: () => ({ status: 200, json: { error: "invalid_grant", error_description: "Refresh token is invalid or expired.", log_id: "L1" } }) }]);
  await assert.rejects(refreshTikTokToken({ client: TIKTOK_CLIENT, refreshToken: "tt-r", fetchImpl: inBody, now }), (error) => error.kind === "auth_error" && /connect command for tiktok again/.test(error.message));
});

test("Meta: the code becomes a short-lived token, then a long-lived one; errors are auth errors without the secret", async () => {
  const fetchImpl = createFakeFetch([
    { match: (call) => call.url.includes("fb_exchange_token="), reply: () => ({ json: { access_token: "long-user", token_type: "bearer", expires_in: 5183944 } }) },
    { match: (call) => call.url.includes("code="), reply: () => ({ json: { access_token: "short-user", token_type: "bearer", expires_in: 3600 } }) },
  ]);
  const app = { appId: "1234", appSecret: "test-meta-secret" };
  const tokens = await exchangeMetaCode({ app, code: "c", redirectUri: "http://localhost:8767/callback/", graphVersion: "v27.0", fetchImpl, now });
  const [first, second] = fetchImpl.calls.map((call) => new URL(call.url));
  assert.equal(first.origin + first.pathname, "https://graph.facebook.com/v27.0/oauth/access_token");
  assert.deepEqual(Object.fromEntries(first.searchParams), { client_id: "1234", redirect_uri: "http://localhost:8767/callback/", client_secret: "test-meta-secret", code: "c" });
  assert.deepEqual(Object.fromEntries(second.searchParams), { grant_type: "fb_exchange_token", client_id: "1234", client_secret: "test-meta-secret", fb_exchange_token: "short-user" });
  assert.deepEqual([tokens.accessToken, tokens.accessTokenExpiresAt], ["long-user", new Date(NOW + 5183944000).toISOString()]);
  const refused = createFakeFetch([{ match: () => true, reply: () => ({ status: 400, json: { error: { message: "Invalid verification code format. test-meta-secret", type: "OAuthException", code: 100 } } }) }]);
  await assert.rejects(exchangeMetaCode({ app, code: "c", redirectUri: "r", fetchImpl: refused, now }), (error) => error.kind === "auth_error" && !error.message.includes("test-meta-secret"));
});
