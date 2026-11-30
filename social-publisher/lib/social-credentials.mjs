/**
 * The access token each direct publisher sends, taken from the token store and refreshed when it is about to
 * expire or an API refused it.
 *
 *   YouTube, TikTok  refresh with the stored refresh token and the owner's app credentials, under the platform's
 *                    lock (TikTok rotates refresh tokens, so two processes must not refresh at once); the new
 *                    tokens are written back before they are used.
 *   Instagram        has no refresh token. The long-lived user token is used while it is valid and the Page token
 *                    (which does not expire) after it, or when the user token is refused.
 *
 * `authorizedRequest` sends one API call with the current token and, when the answer is an auth error, once more
 * with a fresh one.
 */
import { PluginError } from "./shared/graphrt-plugin.mjs";
import { sendHttp } from "./social-http.mjs";
import { readGoogleClient, readTikTokClient, refreshGoogleToken, refreshTikTokToken } from "./social-oauth.mjs";
import { PLATFORM_NAMES } from "./social-post.mjs";

const EXPIRY_MARGIN_MS = 5 * 60 * 1000;
const READ_RETRIES = 2;

/**
 * Creates the token source.
 *
 * @param options - `{store, environment, fetchImpl, readFile, now}` (object)
 * @returns `{get(platform, {staleToken, signal}) -> {record, accessToken}, secretsOf(record) -> string[]}` (object)
 */
export function createTokenSource({ store, environment, fetchImpl, readFile, now = Date.now }) {
  const context = { store, environment, fetchImpl, readFile, now };
  return {
    get: (platform, options = {}) => getToken(context, platform, options),
    secretsOf: (record) => [record?.access_token, record?.refresh_token, record?.page_access_token].filter(Boolean),
  };
}

/**
 * The error for a platform that was never connected.
 *
 * @param platform - youtube, tiktok or instagram (string)
 * @returns PluginError kind `setup_required`
 */
export function notConnected(platform) {
  return new PluginError(`${PLATFORM_NAMES[platform]} is not connected: run the social-publisher connect command for ${platform} once (see the plugin's docs/owner-setup.md)`, { kind: "setup_required" });
}

async function getToken(context, platform, { staleToken, signal }) {
  const record = await context.store.read(platform);
  if (!record) throw notConnected(platform);
  if (platform === "instagram") return pickInstagramToken(context, record, staleToken);
  if (!staleToken && isFresh(record.access_token_expires_at, context.now)) return { record, accessToken: record.access_token };
  return context.store.withLock(platform, async () => {
    const current = await context.store.read(platform);
    if (!current) throw notConnected(platform);
    // Another process may have refreshed while this one waited for the lock.
    const isNewer = staleToken ? current.access_token !== staleToken : false;
    if (isNewer || (!staleToken && isFresh(current.access_token_expires_at, context.now))) return { record: current, accessToken: current.access_token };
    const refreshed = await refresh(context, platform, current, signal);
    return { record: refreshed, accessToken: refreshed.access_token };
  }, signal);
}

async function refresh(context, platform, record, signal) {
  if (!record.refresh_token) throw new PluginError(`The ${PLATFORM_NAMES[platform]} connection has no refresh token; connect ${platform} again`, { kind: "auth_error" });
  if (record.refresh_token_expires_at && Date.parse(record.refresh_token_expires_at) <= context.now()) {
    throw new PluginError(`The ${PLATFORM_NAMES[platform]} connection expired on ${record.refresh_token_expires_at.slice(0, 10)}; connect ${platform} again`, { kind: "auth_error" });
  }
  const dependencies = { readFile: context.readFile };
  const common = { refreshToken: record.refresh_token, fetchImpl: context.fetchImpl, signal, now: context.now };
  const tokens = platform === "youtube"
    ? await refreshGoogleToken({ ...common, client: await readGoogleClient(context.environment, dependencies) })
    : await refreshTikTokToken({ ...common, client: await readTikTokClient(context.environment, dependencies) });
  return context.store.write(platform, {
    ...record,
    access_token: tokens.accessToken,
    access_token_expires_at: tokens.accessTokenExpiresAt,
    refresh_token: tokens.refreshToken ?? record.refresh_token,
    refresh_token_expires_at: tokens.refreshTokenExpiresAt ?? record.refresh_token_expires_at ?? null,
    scope: tokens.scope ?? record.scope ?? null,
  });
}

function pickInstagramToken(context, record, staleToken) {
  const userToken = record.access_token && isFresh(record.access_token_expires_at, context.now, 0) ? record.access_token : null;
  const candidates = [userToken, record.page_access_token].filter(Boolean).filter((token) => token !== staleToken);
  if (candidates.length === 0) {
    throw new PluginError("The Instagram connection's tokens are expired or were refused; run the connect command for instagram again", { kind: "auth_error" });
  }
  return { record, accessToken: candidates[0] };
}

function isFresh(expiresAt, now, marginMs = EXPIRY_MARGIN_MS) {
  if (!expiresAt) return true;
  return Date.parse(expiresAt) - marginMs > now();
}

/**
 * Sends one API call with the platform's token, once more with a fresh token after an auth error, and (for reads
 * only) again after a network error or a 5xx.
 *
 * @param context - `{tokens, fetchImpl, sleep}` (object)
 * @param platform - youtube, tiktok or instagram (string)
 * @param request - `{service, build: (accessToken) => {url, method, headers, body, timeoutMs}, toError: (answer, secrets) => PluginError|null, isRead, signal}` (object)
 * @returns `{answer, record, accessToken}` (Promise<object>)
 * @throws PluginError - The error toError built, or the network error
 */
export async function authorizedRequest(context, platform, { service, build, toError, isRead = false, signal }) {
  let { record, accessToken } = await context.tokens.get(platform, { signal });
  let hasRefreshed = false;
  for (let attempt = 0; ; attempt += 1) {
    const secrets = context.tokens.secretsOf(record);
    const options = build(accessToken);
    let answer;
    try {
      answer = await sendHttp({ fetchImpl: context.fetchImpl, signal, secrets, service, ...options });
    } catch (sendError) {
      if (isRead && sendError.kind === "network_error" && attempt < READ_RETRIES) {
        await context.sleep(1000 * 2 ** attempt, signal);
        continue;
      }
      throw sendError;
    }
    const failure = toError(answer, secrets);
    if (!failure) return { answer, record, accessToken };
    if (failure.kind === "auth_error" && !hasRefreshed) {
      hasRefreshed = true;
      ({ record, accessToken } = await context.tokens.get(platform, { staleToken: accessToken, signal }));
      continue;
    }
    if (isRead && answer.status >= 500 && attempt < READ_RETRIES) {
      await context.sleep(1000 * 2 ** attempt, signal);
      continue;
    }
    throw failure;
  }
}
