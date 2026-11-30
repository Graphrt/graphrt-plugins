/**
 * OAuth for the direct social publishers: the owner's app credentials, the consent URLs, the code exchange and the
 * token refresh, per platform. Checked against the providers' docs (2026-11):
 *
 *   YouTube    Google OAuth 2.0 for installed apps: accounts.google.com/o/oauth2/v2/auth with PKCE (S256, base64url),
 *              access_type=offline + prompt=consent; tokens at oauth2.googleapis.com/token. A loopback redirect
 *              (http://127.0.0.1:<port>/) needs no registration for a Desktop client.
 *   TikTok     Login Kit v2: www.tiktok.com/v2/auth/authorize/ with PKCE (S256, but hex-encoded as TikTok's desktop
 *              docs require); tokens at open.tiktokapis.com/v2/oauth/token/. Access tokens last about 2 hours and
 *              every refresh returns a new refresh token (the old one stops working), so it is saved each time.
 *   Instagram  Facebook Login: www.facebook.com/<version>/dialog/oauth, the code exchanged at
 *              graph.facebook.com/<version>/oauth/access_token, then swapped for a long-lived (about 60 day) user
 *              token. Page tokens taken from a long-lived user token do not expire. There is no refresh token.
 *
 * App credentials come from the owner's own variables and files and are read only when needed; they are never
 * stored with the tokens, logged, or put in a message.
 */
import { createHash, randomBytes } from "node:crypto";
import { readFile as defaultReadFile } from "node:fs/promises";
import { homedir } from "node:os";
import { expandHome, readText } from "./environment-readers.mjs";
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { httpError, redactSecrets, sendHttp } from "./social-http.mjs";

export const OAUTH_VARIABLES = Object.freeze({
  googleClientFile: "SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE",
  tiktokClientKey: "SOCIAL_PUBLISHER_TIKTOK_CLIENT_KEY",
  tiktokClientSecret: "SOCIAL_PUBLISHER_TIKTOK_CLIENT_SECRET",
  tiktokClientSecretPath: "SOCIAL_PUBLISHER_TIKTOK_CLIENT_SECRET_PATH",
  metaAppId: "SOCIAL_PUBLISHER_META_APP_ID",
  metaAppSecret: "SOCIAL_PUBLISHER_META_APP_SECRET",
  metaAppSecretPath: "SOCIAL_PUBLISHER_META_APP_SECRET_PATH",
  metaLoginConfigId: "SOCIAL_PUBLISHER_META_LOGIN_CONFIG_ID",
  metaGraphVersion: "SOCIAL_PUBLISHER_META_GRAPH_VERSION",
});

export const GOOGLE_AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
export const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
export const TIKTOK_AUTHORIZE_URL = "https://www.tiktok.com/v2/auth/authorize/";
export const TIKTOK_TOKEN_URL = "https://open.tiktokapis.com/v2/oauth/token/";
export const DEFAULT_GRAPH_VERSION = "v27.0";

export const DEFAULT_SCOPES = Object.freeze({
  youtube: Object.freeze(["https://www.googleapis.com/auth/youtube.upload", "https://www.googleapis.com/auth/youtube.readonly"]),
  tiktok: Object.freeze(["user.info.basic", "video.upload", "video.publish"]),
  instagram: Object.freeze(["instagram_basic", "instagram_content_publish", "pages_show_list", "pages_read_engagement"]),
});

const MAX_CLIENT_FILE_BYTES = 64 * 1024;
const MAX_SECRET_FILE_BYTES = 8192;

/**
 * The Graph API version: SOCIAL_PUBLISHER_META_GRAPH_VERSION, default v27.0.
 *
 * @param environment - Environment variables (object)
 * @returns e.g. "v27.0" (string)
 * @throws PluginError kind `invalid_input` - When it does not look like vNN.N
 */
export function readGraphVersion(environment = {}) {
  const value = readText(environment, OAUTH_VARIABLES.metaGraphVersion) ?? DEFAULT_GRAPH_VERSION;
  if (!/^v\d{1,3}\.\d$/.test(value)) throw new PluginError(`${OAUTH_VARIABLES.metaGraphVersion} must look like ${DEFAULT_GRAPH_VERSION}`, { kind: "invalid_input" });
  return value;
}

/**
 * Reads the Google OAuth client from the JSON file Google Cloud Console downloads (`installed` for a Desktop client).
 *
 * @param environment - Environment variables (object)
 * @param dependencies - `{readFile}` for tests (object, optional)
 * @returns `{clientId, clientSecret}` (Promise<object>)
 * @throws PluginError kind `setup_required` - When the variable is unset or the file is not a Google OAuth client
 */
export async function readGoogleClient(environment = {}, { readFile = defaultReadFile } = {}) {
  const variable = OAUTH_VARIABLES.googleClientFile;
  const configured = readText(environment, variable);
  if (!configured) throw new PluginError(`Set ${variable} to the Google OAuth client file (Desktop app) from Google Cloud Console`, { kind: "setup_required" });
  const content = await readBoundedFile(expandHome(configured, homeOf(environment), variable), variable, MAX_CLIENT_FILE_BYTES, readFile);
  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch {
    throw new PluginError(`${variable} names a file that is not JSON`, { kind: "setup_required" });
  }
  const client = parsed?.installed ?? parsed?.web;
  if (typeof client?.client_id !== "string" || !client.client_id || typeof client?.client_secret !== "string" || !client.client_secret) {
    throw new PluginError(`${variable} names a file without installed.client_id and client_secret (download the Desktop app client JSON)`, { kind: "setup_required" });
  }
  return { clientId: client.client_id, clientSecret: client.client_secret };
}

/**
 * Reads the TikTok app's client key and secret (the secret from its variable or from the file its _PATH names).
 *
 * @param environment - Environment variables (object)
 * @param dependencies - `{readFile}` for tests (object, optional)
 * @returns `{clientKey, clientSecret}` (Promise<object>)
 * @throws PluginError kind `setup_required` - When either is missing
 */
export async function readTikTokClient(environment = {}, { readFile = defaultReadFile } = {}) {
  const clientKey = readText(environment, OAUTH_VARIABLES.tiktokClientKey);
  if (!clientKey) throw new PluginError(`Set ${OAUTH_VARIABLES.tiktokClientKey} to your TikTok app's client key (developers.tiktok.com > your app)`, { kind: "setup_required" });
  const clientSecret = await readSecret(environment, OAUTH_VARIABLES.tiktokClientSecret, OAUTH_VARIABLES.tiktokClientSecretPath, "TikTok client secret", readFile);
  return { clientKey, clientSecret };
}

/**
 * Reads the Meta app's id and secret, and the optional Facebook Login for Business configuration id.
 *
 * @param environment - Environment variables (object)
 * @param dependencies - `{readFile}` for tests (object, optional)
 * @returns `{appId, appSecret, configId}` (Promise<object>)
 * @throws PluginError kind `setup_required` - When the id or secret is missing
 */
export async function readMetaApp(environment = {}, { readFile = defaultReadFile } = {}) {
  const appId = readText(environment, OAUTH_VARIABLES.metaAppId);
  if (!appId || !/^\d{1,30}$/.test(appId)) throw new PluginError(`Set ${OAUTH_VARIABLES.metaAppId} to your Meta app id (digits, developers.facebook.com > your app)`, { kind: "setup_required" });
  const appSecret = await readSecret(environment, OAUTH_VARIABLES.metaAppSecret, OAUTH_VARIABLES.metaAppSecretPath, "Meta app secret", readFile);
  const configId = readText(environment, OAUTH_VARIABLES.metaLoginConfigId);
  return { appId, appSecret, configId };
}

async function readSecret(environment, variable, pathVariable, label, readFile) {
  const direct = readText(environment, variable);
  if (direct) return direct;
  const configured = readText(environment, pathVariable);
  if (!configured) throw new PluginError(`No ${label}: set ${variable}, or ${pathVariable} to a file that holds only it`, { kind: "setup_required" });
  const secret = (await readBoundedFile(expandHome(configured, homeOf(environment), pathVariable), pathVariable, MAX_SECRET_FILE_BYTES, readFile)).trim();
  if (!secret || /[\s\0]/.test(secret)) throw new PluginError(`${pathVariable} names a file that does not hold a single ${label}`, { kind: "setup_required" });
  return secret;
}

async function readBoundedFile(path, variable, maxBytes, readFile) {
  let content;
  try {
    content = await readFile(path);
  } catch (readError) {
    throw new PluginError(`${variable} names a file that cannot be read (${readError.code ?? "error"})`, { kind: "setup_required" });
  }
  if (content.length > maxBytes) throw new PluginError(`${variable} names a file larger than ${maxBytes} bytes`, { kind: "setup_required" });
  return content.toString("utf8");
}

function homeOf(environment) {
  return environment.HOME || environment.USERPROFILE || homedir();
}

/**
 * A fresh PKCE verifier and its S256 challenge.
 *
 * @param encoding - "base64url" (RFC 7636, Google) or "hex" (TikTok's desktop flow) (string)
 * @returns `{verifier, challenge}` (object)
 */
export function createPkcePair(encoding = "base64url") {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest(encoding) };
}

/**
 * The consent URL the owner opens once per platform.
 *
 * @param platform - youtube, tiktok or instagram (string)
 * @param options - `{clientId, redirectUri, state, codeChallenge, scopes, configId, graphVersion}` (object)
 * @returns URL (string)
 */
export function buildAuthorizationUrl(platform, { clientId, redirectUri, state, codeChallenge, scopes = DEFAULT_SCOPES[platform], configId, graphVersion = DEFAULT_GRAPH_VERSION }) {
  if (platform === "youtube") {
    return withQuery(GOOGLE_AUTHORIZE_URL, {
      client_id: clientId, redirect_uri: redirectUri, response_type: "code", scope: scopes.join(" "),
      access_type: "offline", prompt: "consent", include_granted_scopes: "true", state, code_challenge: codeChallenge, code_challenge_method: "S256",
    });
  }
  if (platform === "tiktok") {
    return withQuery(TIKTOK_AUTHORIZE_URL, {
      client_key: clientId, scope: scopes.join(","), response_type: "code", redirect_uri: redirectUri, state, code_challenge: codeChallenge, code_challenge_method: "S256",
    });
  }
  if (platform === "instagram") {
    // Facebook Login for Business uses a configuration id in place of scopes; classic Facebook Login uses scopes.
    const access = configId ? { config_id: configId } : { scope: scopes.join(",") };
    return withQuery(`https://www.facebook.com/${graphVersion}/dialog/oauth`, { client_id: clientId, redirect_uri: redirectUri, state, response_type: "code", ...access });
  }
  throw new PluginError(`Unknown platform ${JSON.stringify(platform)}`, { kind: "invalid_input" });
}

function withQuery(base, query) {
  const url = new URL(base);
  for (const [name, value] of Object.entries(query)) if (value !== undefined && value !== null) url.searchParams.set(name, String(value));
  return url.toString();
}

/**
 * Exchanges a Google authorization code for tokens.
 *
 * @param options - `{client, code, redirectUri, codeVerifier, fetchImpl, signal, now}` (object)
 * @returns Normalised tokens `{accessToken, accessTokenExpiresAt, refreshToken, refreshTokenExpiresAt, scope}` (Promise<object>)
 */
export async function exchangeGoogleCode({ client, code, redirectUri, codeVerifier, fetchImpl, signal, now = Date.now }) {
  const form = { code, client_id: client.clientId, client_secret: client.clientSecret, redirect_uri: redirectUri, grant_type: "authorization_code", code_verifier: codeVerifier };
  const body = await postTokenForm({ service: "Google OAuth", url: GOOGLE_TOKEN_URL, form, fetchImpl, signal, secrets: [code, client.clientSecret, codeVerifier] });
  if (typeof body.refresh_token !== "string" || !body.refresh_token) {
    throw new PluginError("Google returned no refresh token; remove the app's access at myaccount.google.com/permissions and connect again", { kind: "auth_error" });
  }
  return normaliseTokens(body, now);
}

/**
 * Gets a new Google access token with the refresh token.
 *
 * @param options - `{client, refreshToken, fetchImpl, signal, now}` (object)
 * @returns Normalised tokens; refreshToken is the same one unless Google sent a new one (Promise<object>)
 * @throws PluginError kind `auth_error` - When the refresh token is expired or revoked (connect again)
 */
export async function refreshGoogleToken({ client, refreshToken, fetchImpl, signal, now = Date.now }) {
  const form = { client_id: client.clientId, client_secret: client.clientSecret, refresh_token: refreshToken, grant_type: "refresh_token" };
  const body = await postTokenForm({ service: "Google OAuth", url: GOOGLE_TOKEN_URL, form, fetchImpl, signal, secrets: [refreshToken, client.clientSecret], expiredHint: GOOGLE_EXPIRED_HINT });
  return { ...normaliseTokens(body, now), refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : refreshToken };
}

const GOOGLE_EXPIRED_HINT = "the YouTube connection expired or was revoked: run the connect command for youtube again (while the Google OAuth consent screen is in Testing, Google ends the connection after 7 days; publish it to Production to stop that)";

/**
 * Exchanges a TikTok authorization code for tokens.
 *
 * @param options - `{client, code, redirectUri, codeVerifier, fetchImpl, signal, now}` (object)
 * @returns Normalised tokens plus `openId` (Promise<object>)
 */
export async function exchangeTikTokCode({ client, code, redirectUri, codeVerifier, fetchImpl, signal, now = Date.now }) {
  const form = { client_key: client.clientKey, client_secret: client.clientSecret, code, grant_type: "authorization_code", redirect_uri: redirectUri, code_verifier: codeVerifier };
  const body = await postTokenForm({ service: "TikTok OAuth", url: TIKTOK_TOKEN_URL, form, fetchImpl, signal, secrets: [code, client.clientSecret, codeVerifier] });
  return normaliseTokens(body, now);
}

/**
 * Gets a new TikTok access token. TikTok rotates the refresh token: the returned one replaces the old one.
 *
 * @param options - `{client, refreshToken, fetchImpl, signal, now}` (object)
 * @returns Normalised tokens (Promise<object>)
 * @throws PluginError kind `auth_error` - When the refresh token is expired or revoked (connect again)
 */
export async function refreshTikTokToken({ client, refreshToken, fetchImpl, signal, now = Date.now }) {
  const form = { client_key: client.clientKey, client_secret: client.clientSecret, grant_type: "refresh_token", refresh_token: refreshToken };
  const body = await postTokenForm({ service: "TikTok OAuth", url: TIKTOK_TOKEN_URL, form, fetchImpl, signal, secrets: [refreshToken, client.clientSecret], expiredHint: "the TikTok connection expired or was revoked: run the connect command for tiktok again" });
  return { ...normaliseTokens(body, now), refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : refreshToken };
}

/**
 * Exchanges a Facebook Login code for a short-lived user token, then for a long-lived one.
 *
 * @param options - `{app, code, redirectUri, graphVersion, fetchImpl, signal, now}` (object)
 * @returns `{accessToken, accessTokenExpiresAt}` of the long-lived user token (Promise<object>)
 */
export async function exchangeMetaCode({ app, code, redirectUri, graphVersion = DEFAULT_GRAPH_VERSION, fetchImpl, signal, now = Date.now }) {
  const base = `https://graph.facebook.com/${graphVersion}/oauth/access_token`;
  const secrets = [code, app.appSecret];
  const shortLived = await getGraphToken({ url: withQuery(base, { client_id: app.appId, redirect_uri: redirectUri, client_secret: app.appSecret, code }), fetchImpl, signal, secrets });
  const longLived = await getGraphToken({
    url: withQuery(base, { grant_type: "fb_exchange_token", client_id: app.appId, client_secret: app.appSecret, fb_exchange_token: shortLived.access_token }),
    fetchImpl, signal, secrets: [...secrets, shortLived.access_token],
  });
  return normaliseTokens(longLived, now);
}

async function getGraphToken({ url, fetchImpl, signal, secrets }) {
  const answer = await sendHttp({ fetchImpl, url, headers: { accept: "application/json" }, signal, secrets, service: "Facebook Login" });
  const body = answer.json ?? {};
  if (!answer.ok || body.error) {
    const detail = body.error?.message ?? body.error_description ?? "";
    throw httpError({ service: "Facebook Login", status: answer.status, detail, secrets, kind: answer.status >= 500 ? "api_error" : "auth_error" });
  }
  if (typeof body.access_token !== "string" || !body.access_token) throw new PluginError("Facebook Login returned no access token", { kind: "api_error" });
  return body;
}

async function postTokenForm({ service, url, form, fetchImpl, signal, secrets, expiredHint }) {
  const answer = await sendHttp({
    fetchImpl, url, method: "POST", signal, secrets, service,
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(form).toString(),
  });
  const body = answer.json ?? {};
  // TikTok can report an OAuth error inside an HTTP 200 body.
  const errorCode = typeof body.error === "string" ? body.error : body.error?.code;
  if (!answer.ok || (errorCode && errorCode !== "ok")) {
    const description = typeof body.error_description === "string" ? body.error_description : body.error?.message ?? "";
    const isExpiredGrant = errorCode === "invalid_grant" || /refresh[_ ]token/i.test(description);
    const isBadClient = errorCode === "invalid_client" || errorCode === "unauthorized_client";
    const detail = [errorCode, description].filter(Boolean).join(": ");
    if (isExpiredGrant && expiredHint) throw new PluginError(redactSecrets(`${service}: ${expiredHint} (${detail})`, secrets), { kind: "auth_error" });
    if (isBadClient) throw new PluginError(redactSecrets(`${service} refused the app credentials (${detail}); check the app's client id (key) and secret`, secrets), { kind: "setup_required" });
    throw httpError({ service, status: answer.status, detail, secrets, kind: answer.status >= 500 ? "api_error" : answer.status === 429 ? "rate_limited" : "auth_error" });
  }
  if (typeof body.access_token !== "string" || !body.access_token) throw new PluginError(`${service} returned no access token`, { kind: "api_error" });
  return body;
}

function normaliseTokens(body, now) {
  const at = now();
  const expiresIn = Number(body.expires_in);
  const refreshExpiresIn = Number(body.refresh_expires_in);
  return {
    accessToken: body.access_token,
    accessTokenExpiresAt: Number.isFinite(expiresIn) && expiresIn > 0 ? new Date(at + expiresIn * 1000).toISOString() : null,
    refreshToken: typeof body.refresh_token === "string" && body.refresh_token ? body.refresh_token : null,
    refreshTokenExpiresAt: Number.isFinite(refreshExpiresIn) && refreshExpiresIn > 0 ? new Date(at + refreshExpiresIn * 1000).toISOString() : null,
    scope: typeof body.scope === "string" ? body.scope : null,
    openId: typeof body.open_id === "string" ? body.open_id : null,
  };
}
