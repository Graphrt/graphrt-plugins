/**
 * The one-time connect flow per platform, used by bin/connect.mjs: build the consent URL, receive the code on the
 * local redirect (or from a pasted address), exchange it for tokens, look up the account, and save the tokens in
 * the token folder (mode 0600). Nothing secret is printed; the summary names the account and the file.
 *
 * Redirects (register them exactly as shown, see docs/owner-setup.md):
 *   youtube    http://127.0.0.1:<any free port>/  (a Google "Desktop app" client accepts every loopback port)
 *   tiktok     http://127.0.0.1:8766/callback/
 *   instagram  http://localhost:8767/callback/, or https://www.facebook.com/connect/login_success.html with --paste
 */
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import {
  buildAuthorizationUrl, createPkcePair, DEFAULT_SCOPES, exchangeGoogleCode, exchangeMetaCode, exchangeTikTokCode,
  readGoogleClient, readGraphVersion, readMetaApp, readTikTokClient,
} from "./social-oauth.mjs";
import { sendHttp } from "./social-http.mjs";
import { graphBaseUrl } from "./social-instagram.mjs";
import { SOCIAL_PLATFORMS } from "./social-post.mjs";
import { TIKTOK_API_URL } from "./social-tiktok.mjs";
import { YOUTUBE_API_URL } from "./social-youtube.mjs";

export const REDIRECT_DEFAULTS = Object.freeze({
  youtube: Object.freeze({ hosts: ["127.0.0.1"], hostName: "127.0.0.1", port: 0, path: "/" }),
  tiktok: Object.freeze({ hosts: ["127.0.0.1"], hostName: "127.0.0.1", port: 8766, path: "/callback/" }),
  instagram: Object.freeze({ hosts: ["127.0.0.1", "::1"], hostName: "localhost", port: 8767, path: "/callback/" }),
});
export const CODE_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Whether a redirect URI points at this machine's loopback (so the receiver can catch it).
 *
 * @param redirectUri - URI (string)
 * @returns True for http://127.0.0.1, http://[::1] or http://localhost (boolean)
 */
export function isLoopbackRedirect(redirectUri) {
  try {
    const url = new URL(redirectUri);
    return url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname);
  } catch {
    return false;
  }
}

/**
 * Connects one platform.
 *
 * @param options - `{platform, port, redirectUri, scopes, pageId, paste, environment, fetchImpl, readFile, store,
 *   openRedirect, log, now}`. `openRedirect({platform, port, path, hosts, hostName, redirectUri, paste})` returns
 *   `{redirectUri, waitForCode({state, timeoutMs}), close()}`; `log(text)` shows a line to the owner (object)
 * @returns Summary without secrets `{platform, account, token_file, access_token_expires_at, refresh_token_expires_at, scope}` (Promise<object>)
 */
export async function connectPlatform({ platform, port, redirectUri, scopes, pageId, paste = false, environment = {}, fetchImpl, readFile, store, openRedirect, log, now = Date.now }) {
  if (!SOCIAL_PLATFORMS.includes(platform)) throw new Error(`Unknown platform ${JSON.stringify(platform)}; use one of ${SOCIAL_PLATFORMS.join(", ")}`);
  const fetchFunction = fetchImpl ?? ((...fetchArguments) => globalThis.fetch(...fetchArguments));
  const dependencies = { readFile };
  const defaults = REDIRECT_DEFAULTS[platform];
  const requestedScopes = scopes?.length ? scopes : [...DEFAULT_SCOPES[platform]];
  // Read the app credentials first, so a missing setting fails before the browser is involved.
  const credentials = platform === "youtube" ? await readGoogleClient(environment, dependencies)
    : platform === "tiktok" ? await readTikTokClient(environment, dependencies)
      : await readMetaApp(environment, dependencies);
  const graphVersion = readGraphVersion(environment);
  const redirect = await openRedirect({ platform, port: port ?? defaults.port, path: defaults.path, hosts: defaults.hosts, hostName: defaults.hostName, redirectUri, paste: paste || (redirectUri ? !isLoopbackRedirect(redirectUri) : false) });
  try {
    const state = randomBytes(16).toString("hex");
    const pkce = platform === "instagram" ? null : createPkcePair(platform === "tiktok" ? "hex" : "base64url");
    const authorizationUrl = buildAuthorizationUrl(platform, {
      clientId: credentials.clientId ?? credentials.clientKey ?? credentials.appId,
      redirectUri: redirect.redirectUri, state, codeChallenge: pkce?.challenge, scopes: requestedScopes, configId: credentials.configId, graphVersion,
    });
    log(`Open this address in a browser, signed in as the account to connect:\n\n${authorizationUrl}\n`);
    const { code } = await redirect.waitForCode({ state, timeoutMs: CODE_TIMEOUT_MS });
    const common = { code, redirectUri: redirect.redirectUri, fetchImpl: fetchFunction, now };
    let record;
    if (platform === "youtube") {
      const tokens = await exchangeGoogleCode({ ...common, client: credentials, codeVerifier: pkce.verifier });
      record = {
        client_id: credentials.clientId, access_token: tokens.accessToken, access_token_expires_at: tokens.accessTokenExpiresAt,
        refresh_token: tokens.refreshToken, refresh_token_expires_at: tokens.refreshTokenExpiresAt, scope: tokens.scope ?? requestedScopes.join(" "),
        account: await lookUpYouTubeChannel(fetchFunction, tokens.accessToken),
      };
    } else if (platform === "tiktok") {
      const tokens = await exchangeTikTokCode({ ...common, client: credentials, codeVerifier: pkce.verifier });
      record = {
        client_id: credentials.clientKey, access_token: tokens.accessToken, access_token_expires_at: tokens.accessTokenExpiresAt,
        refresh_token: tokens.refreshToken, refresh_token_expires_at: tokens.refreshTokenExpiresAt, scope: tokens.scope ?? requestedScopes.join(","),
        account: (await lookUpTikTokUser(fetchFunction, tokens.accessToken)) ?? { id: tokens.openId, name: "" },
      };
    } else {
      const tokens = await exchangeMetaCode({ ...common, app: credentials, graphVersion });
      const page = await choosePage(fetchFunction, graphBaseUrl(graphVersion), tokens.accessToken, pageId);
      record = {
        client_id: credentials.appId, access_token: tokens.accessToken, access_token_expires_at: tokens.accessTokenExpiresAt,
        refresh_token: null, refresh_token_expires_at: null, scope: credentials.configId ? null : requestedScopes.join(","),
        page_id: page.id, page_access_token: page.access_token, ig_user_id: page.instagram_business_account.id,
        account: { id: page.instagram_business_account.id, name: page.instagram_business_account.username ?? "", page_name: page.name ?? "" },
      };
    }
    await store.write(platform, { ...record, connected_at: new Date(now()).toISOString() });
    return {
      platform, account: record.account, token_file: join(store.directory, `${platform}.json`),
      access_token_expires_at: record.access_token_expires_at, refresh_token_expires_at: record.refresh_token_expires_at, scope: record.scope,
    };
  } finally {
    await redirect.close();
  }
}

async function getJson(fetchImpl, url, accessToken, service) {
  const answer = await sendHttp({ fetchImpl, url, headers: { authorization: `Bearer ${accessToken}`, accept: "application/json" }, secrets: [accessToken], service });
  return answer.ok ? answer.json : null;
}

async function lookUpYouTubeChannel(fetchImpl, accessToken) {
  const body = await getJson(fetchImpl, `${YOUTUBE_API_URL}/channels?part=snippet&mine=true`, accessToken, "YouTube").catch(() => null);
  const channel = body?.items?.[0];
  return channel ? { id: channel.id, name: channel.snippet?.title ?? "" } : null;
}

async function lookUpTikTokUser(fetchImpl, accessToken) {
  const body = await getJson(fetchImpl, `${TIKTOK_API_URL}/user/info/?fields=open_id,display_name`, accessToken, "TikTok").catch(() => null);
  const user = body?.data?.user;
  return user?.open_id ? { id: user.open_id, name: user.display_name ?? "" } : null;
}

/**
 * Picks the Facebook Page whose Instagram professional account to connect.
 *
 * @returns The page `{id, name, access_token, instagram_business_account: {id, username}}` (Promise<object>)
 * @throws Error - When no page has an Instagram account, or several do and none was chosen with --page-id
 */
async function choosePage(fetchImpl, base, userToken, pageId) {
  const fields = "id,name,access_token,instagram_business_account{id,username}";
  const answer = await sendHttp({ fetchImpl, url: `${base}/me/accounts?fields=${encodeURIComponent(fields)}&limit=100`, headers: { authorization: `Bearer ${userToken}`, accept: "application/json" }, secrets: [userToken], service: "Facebook" });
  if (!answer.ok) throw new Error(`Facebook did not list your Pages (HTTP ${answer.status}: ${answer.json?.error?.message ?? "no details"}); allow pages_show_list when you connect`);
  const pages = Array.isArray(answer.json?.data) ? answer.json.data : [];
  const withInstagram = pages.filter((page) => page?.instagram_business_account?.id && page.access_token);
  const describe = (page) => `${page.name ?? "?"} (page ${page.id}) -> @${page.instagram_business_account?.username ?? "?"}`;
  if (pageId) {
    const chosen = withInstagram.find((page) => String(page.id) === String(pageId));
    if (!chosen) throw new Error(`Page ${pageId} is not among your Pages with an Instagram professional account: ${withInstagram.map(describe).join("; ") || "none"}`);
    return chosen;
  }
  if (withInstagram.length === 1) return withInstagram[0];
  if (withInstagram.length === 0) throw new Error("None of the Pages you allowed has an Instagram professional account linked. Link one in Meta Business Suite (or the Instagram app) and connect again");
  throw new Error(`Several Pages have an Instagram account; run again with --page-id <id>: ${withInstagram.map(describe).join("; ")}`);
}
