/**
 * The connect command: arguments, the loopback receiver (a real server on 127.0.0.1, no network), and the full
 * connect flow per platform with a fake browser redirect and fake token endpoints.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { parseArguments } from "../bin/connect.mjs";
import { connectPlatform, isLoopbackRedirect } from "../lib/connect.mjs";
import { parseRedirect, startLoopbackReceiver } from "../lib/loopback.mjs";
import { createFakeFetch, NOW, withSocialFolder } from "./social-test-helpers.mjs";

/** A browser that "allows" at once: it reads the consent URL the command logs and redirects with a code. */
function fakeBrowser({ code = "the-code", redirectUri } = {}) {
  const seen = {};
  const openRedirect = async (options) => {
    seen.options = options;
    const uri = options.redirectUri ?? redirectUri ?? `http://${options.hostName}:${options.port || 50123}${options.path}`;
    return {
      redirectUri: uri,
      close: async () => { seen.closed = true; },
      waitForCode: async ({ state }) => {
        seen.state = state;
        return parseRedirect(`${uri}?code=${code}&state=${state}`, state);
      },
    };
  };
  const log = (text) => {
    seen.authorizationUrl = new URL(text.match(/https:\/\/\S+/)[0]);
  };
  return { openRedirect, log, seen };
}

test("arguments: platform and options; bad values are refused", () => {
  assert.deepEqual(parseArguments(["tiktok", "--port", "9000", "--scopes", "user.info.basic,video.upload"]), { paste: false, help: false, platform: "tiktok", port: 9000, scopes: ["user.info.basic", "video.upload"] });
  assert.deepEqual(parseArguments(["instagram", "--paste", "--redirect-uri", "https://www.facebook.com/connect/login_success.html", "--page-id", "555"]).pageId, "555");
  assert.throws(() => parseArguments(["youtube", "--port", "0"]), /--port/);
  assert.throws(() => parseArguments(["youtube", "--bogus"]), /Unknown option/);
  assert.equal(isLoopbackRedirect("http://127.0.0.1:8766/callback/"), true);
  assert.equal(isLoopbackRedirect("https://www.facebook.com/connect/login_success.html"), false);
});

test("parseRedirect checks the state and reports provider errors", () => {
  assert.deepEqual(parseRedirect("http://127.0.0.1:1/cb?code=abc&state=s", "s"), { code: "abc" });
  assert.throws(() => parseRedirect("http://127.0.0.1:1/cb?code=abc&state=other", "s"), /state/);
  assert.throws(() => parseRedirect("http://127.0.0.1:1/cb?error=access_denied&error_description=User+denied&state=s", "s"), /access_denied \(User denied\)/);
  assert.throws(() => parseRedirect("not a url", "s"), /not a URL/);
});

test("the loopback receiver answers the redirect once and ignores a wrong state", async () => {
  const receiver = await startLoopbackReceiver({ port: 0, path: "/callback/" });
  try {
    const waiting = receiver.waitForCode({ state: "s1", timeoutMs: 5000 });
    const base = `http://127.0.0.1:${receiver.port}`;
    assert.equal((await fetch(`${base}/other`)).status, 404);
    assert.equal((await fetch(`${base}/callback/?code=x&state=wrong`)).status, 400);
    const page = await fetch(`${base}/callback/?code=good&state=s1`);
    assert.equal(page.status, 200);
    assert.match(await page.text(), /Connected/);
    assert.deepEqual(await waiting, { code: "good" });
  } finally {
    await receiver.close();
  }
});

test("youtube: PKCE base64url, loopback redirect, tokens saved 0600 with the channel; nothing secret in the summary", async () => {
  await withSocialFolder(async ({ environment, store, tokenDirectory }) => {
    const browser = fakeBrowser();
    const fetchImpl = createFakeFetch([
      { match: (call) => call.url === "https://oauth2.googleapis.com/token", reply: () => ({ json: { access_token: "yt-a", expires_in: 3599, refresh_token: "yt-r", scope: "https://www.googleapis.com/auth/youtube.upload https://www.googleapis.com/auth/youtube.readonly" } }) },
      { match: (call) => call.url.startsWith("https://www.googleapis.com/youtube/v3/channels"), reply: () => ({ json: { items: [{ id: "UC1", snippet: { title: "My Channel" } }] } }) },
    ]);
    const summary = await connectPlatform({ platform: "youtube", environment, fetchImpl, store, openRedirect: browser.openRedirect, log: browser.log, now: () => NOW });
    const exchange = fetchImpl.calls[0].form;
    assert.equal(browser.seen.authorizationUrl.searchParams.get("code_challenge"), createHash("sha256").update(exchange.code_verifier).digest("base64url"));
    assert.equal(exchange.redirect_uri, "http://127.0.0.1:50123/");
    assert.equal(browser.seen.authorizationUrl.searchParams.get("redirect_uri"), "http://127.0.0.1:50123/");
    assert.equal(browser.seen.closed, true);
    const saved = await store.read("youtube");
    assert.deepEqual([saved.access_token, saved.refresh_token, saved.account, saved.client_id], ["yt-a", "yt-r", { id: "UC1", name: "My Channel" }, "test-client.apps.example"]);
    assert.equal(JSON.stringify(saved).includes("test-google-secret"), false);
    if (process.platform !== "win32") assert.equal((await stat(summary.token_file)).mode & 0o777, 0o600);
    assert.equal(summary.token_file.startsWith(tokenDirectory), true);
    assert.equal(/yt-a|yt-r/.test(JSON.stringify(summary)), false);
  });
});

test("tiktok: hex PKCE, the registered redirect, the open id and the refresh token's expiry", async () => {
  await withSocialFolder(async ({ environment, store }) => {
    const browser = fakeBrowser();
    const fetchImpl = createFakeFetch([
      { match: (call) => call.url === "https://open.tiktokapis.com/v2/oauth/token/", reply: () => ({ json: { access_token: "tt-a", expires_in: 7200, refresh_token: "tt-r", refresh_expires_in: 15552000, open_id: "open-1", scope: "user.info.basic,video.upload" } }) },
      { match: (call) => call.url.startsWith("https://open.tiktokapis.com/v2/user/info/"), reply: () => ({ json: { data: { user: { open_id: "open-1", display_name: "Creator" } }, error: { code: "ok" } } }) },
    ]);
    const summary = await connectPlatform({ platform: "tiktok", environment, fetchImpl, store, openRedirect: browser.openRedirect, log: browser.log, now: () => NOW });
    assert.deepEqual([browser.seen.options.port, browser.seen.options.path], [8766, "/callback/"]);
    const exchange = fetchImpl.calls[0].form;
    assert.equal(browser.seen.authorizationUrl.searchParams.get("code_challenge"), createHash("sha256").update(exchange.code_verifier).digest("hex"));
    assert.equal(exchange.redirect_uri, "http://127.0.0.1:8766/callback/");
    assert.deepEqual([summary.account, summary.refresh_token_expires_at], [{ id: "open-1", name: "Creator" }, new Date(NOW + 15552000000).toISOString()]);
    assert.equal((await store.read("tiktok")).scope, "user.info.basic,video.upload");
  });
});

test("instagram: long-lived user token, the one Page with an Instagram account and its token; several Pages need --page-id", async () => {
  await withSocialFolder(async ({ environment, store }) => {
    const metaEnvironment = { ...environment, SOCIAL_PUBLISHER_META_APP_ID: "1234", SOCIAL_PUBLISHER_META_APP_SECRET: "test-meta-secret" };
    const pages = [
      { id: "555", name: "My Brand", access_token: "page-token-555", instagram_business_account: { id: "17841400000000001", username: "mybrand" } },
      { id: "556", name: "No IG Page", access_token: "page-token-556" },
    ];
    const routes = (pageList) => [
      { match: (call) => call.url.includes("fb_exchange_token="), reply: () => ({ json: { access_token: "long-user", expires_in: 5183944 } }) },
      { match: (call) => call.url.includes("/oauth/access_token"), reply: () => ({ json: { access_token: "short-user", expires_in: 3600 } }) },
      { match: (call) => call.url.includes("/me/accounts"), reply: () => ({ json: { data: pageList } }) },
    ];
    const browser = fakeBrowser();
    const fetchImpl = createFakeFetch(routes(pages));
    const summary = await connectPlatform({ platform: "instagram", environment: metaEnvironment, fetchImpl, store, openRedirect: browser.openRedirect, log: browser.log, now: () => NOW });
    assert.equal(browser.seen.authorizationUrl.origin + browser.seen.authorizationUrl.pathname, "https://www.facebook.com/v27.0/dialog/oauth");
    assert.equal(fetchImpl.calls[2].headers.authorization, "Bearer long-user");
    const saved = await store.read("instagram");
    assert.deepEqual([saved.access_token, saved.page_access_token, saved.ig_user_id, saved.page_id], ["long-user", "page-token-555", "17841400000000001", "555"]);
    assert.deepEqual(summary.account, { id: "17841400000000001", name: "mybrand", page_name: "My Brand" });
    const two = [...pages, { id: "557", name: "Other", access_token: "page-token-557", instagram_business_account: { id: "17841400000000009", username: "other" } }];
    await assert.rejects(connectPlatform({ platform: "instagram", environment: metaEnvironment, fetchImpl: createFakeFetch(routes(two)), store, ...fakeBrowser(), now: () => NOW }), (error) =>
      /--page-id/.test(error.message) && /My Brand \(page 555\) -> @mybrand/.test(error.message) && !error.message.includes("page-token"));
    const chosen = await connectPlatform({ platform: "instagram", pageId: "557", environment: metaEnvironment, fetchImpl: createFakeFetch(routes(two)), store, ...fakeBrowser(), now: () => NOW });
    assert.equal(chosen.account.name, "other");
    await assert.rejects(connectPlatform({ platform: "instagram", environment: metaEnvironment, fetchImpl: createFakeFetch(routes([pages[1]])), store, ...fakeBrowser(), now: () => NOW }), /None of the Pages/);
  });
});

test("a non-loopback redirect switches to paste mode; missing app credentials fail before the browser", async () => {
  await withSocialFolder(async ({ environment, store }) => {
    const browser = fakeBrowser();
    await assert.rejects(connectPlatform({ platform: "instagram", redirectUri: "https://www.facebook.com/connect/login_success.html", environment, fetchImpl: createFakeFetch([]), store, ...browser }), { kind: "setup_required" });
    assert.equal(browser.seen.options, undefined);
    const paste = fakeBrowser();
    const metaEnvironment = { ...environment, SOCIAL_PUBLISHER_META_APP_ID: "1234", SOCIAL_PUBLISHER_META_APP_SECRET: "test-meta-secret" };
    await assert.rejects(connectPlatform({ platform: "instagram", redirectUri: "https://www.facebook.com/connect/login_success.html", environment: metaEnvironment, fetchImpl: createFakeFetch([]), store, ...paste }));
    assert.equal(paste.seen.options.paste, true);
    await assert.rejects(connectPlatform({ platform: "facebook", environment, store, ...fakeBrowser() }), /Unknown platform/);
  });
});
