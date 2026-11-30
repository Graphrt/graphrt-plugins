import { test } from "node:test";
import assert from "node:assert/strict";
import { createDirectPublisher, planDirectPublish, readDirectPublishingSettings } from "../lib/social-publisher.mjs";
import { buildReelContainer } from "../lib/social-instagram.mjs";
import { createFakeFetch, createInstantSleep, HOUR_AGO, NOW, samplePost, saveConnections, VIDEO_BYTES, withSocialFolder } from "./social-test-helpers.mjs";

const BASE = "https://graph.facebook.com/v27.0";
const IG = "17841400000000001";
const RUPLOAD = `https://rupload.facebook.com/ig-api-upload/v27.0/90001`;
const at = (path) => (call) => call.url === `${BASE}${path}`;
const quotaRoute = (used = 3) => ({ match: at(`/${IG}/content_publishing_limit?fields=quota_usage,config`), reply: () => ({ json: { data: [{ quota_usage: used, config: { quota_total: 50, quota_duration: 86400 } }] } }) });
const containerRoute = { match: at(`/${IG}/media`), reply: () => ({ json: { id: "90001", uri: RUPLOAD } }) };
const uploadRoute = { match: (call) => call.url === RUPLOAD, reply: () => ({ json: { success: true, message: "Upload successful." } }) };
const statusRoute = (code) => ({ match: at("/90001?fields=status_code,status"), reply: () => ({ json: { status_code: code, status: code === "ERROR" ? "Error: 2207026" : "", id: "90001" } }) });
const publishRoute = { match: at(`/${IG}/media_publish`), reply: () => ({ json: { id: "18000000000000002" } }) };
const permalinkRoute = { match: at("/18000000000000002?fields=permalink"), reply: () => ({ json: { permalink: "https://www.instagram.com/reel/abc/" } }) };

function publisher(environment, fetchImpl, sleep = createInstantSleep()) {
  return createDirectPublisher({ environment, fetchImpl, sleep, now: () => NOW });
}

test("a private post is skipped without any request: Instagram has no private Reels", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([]);
    const outcome = await publisher(environment, fetchImpl).publish({ platform: "instagram", video, post: samplePost() });
    assert.deepEqual([outcome.status, fetchImpl.calls.length], ["skipped", 0]);
    assert.match(outcome.note, /no private or draft Reels/);
  });
});

test("a public Reel: quota check, resumable container, bytes to rupload with OAuth header, wait for FINISHED, publish, permalink", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([quotaRoute(), containerRoute, uploadRoute, { ...statusRoute("IN_PROGRESS"), once: true }, statusRoute("FINISHED"), publishRoute, permalinkRoute]);
    const sleep = createInstantSleep();
    const outcome = await publisher(environment, fetchImpl, sleep).publish({ platform: "instagram", video, post: samplePost({ visibility: "public" }) });
    const [quota, container, upload, , , publish] = fetchImpl.calls;
    assert.equal(quota.headers.authorization, "Bearer ig-user-token");
    assert.deepEqual(container.form, { media_type: "REELS", upload_type: "resumable", caption: "Short answer.\n\n#onion #science", share_to_feed: "true" });
    assert.deepEqual([upload.method, upload.headers.authorization, upload.headers.offset, upload.headers.file_size], ["POST", "OAuth ig-user-token", "0", String(VIDEO_BYTES.length)]);
    assert.deepEqual(Buffer.from(upload.body), VIDEO_BYTES);
    assert.deepEqual(publish.form, { creation_id: "90001" });
    assert.deepEqual(outcome, { platform: "instagram", status: "published", visibility: "public", id: "18000000000000002", url: "https://www.instagram.com/reel/abc/", note: "posted publicly; see the Instagram app: your profile's Reels" });
    assert.deepEqual(sleep.waits, [15000, 15000]);
  });
});

test("after the user token expires, the Page token (no expiry) is used; a refused user token falls back to it", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store, { instagram: { access_token_expires_at: HOUR_AGO } });
    const fetchImpl = createFakeFetch([quotaRoute(), containerRoute, uploadRoute, statusRoute("FINISHED"), publishRoute, permalinkRoute]);
    await publisher(environment, fetchImpl).publish({ platform: "instagram", video, post: samplePost({ visibility: "public" }) });
    assert.equal(fetchImpl.calls.every((call) => /ig-page-token/.test(call.headers.authorization)), true);
    await saveConnections(store);
    const refused = createFakeFetch([
      { match: (call) => call.headers.authorization === "Bearer ig-user-token", reply: () => ({ status: 400, json: { error: { message: "Error validating access token: Session has expired", type: "OAuthException", code: 190, fbtrace_id: "T1" } } }) },
      { match: at(`/${IG}?fields=id,username`), reply: () => ({ json: { id: IG, username: "mybrand" } }) },
      quotaRoute(),
    ]);
    const [entry] = await publisher(environment, refused).check({ platforms: ["instagram"] });
    assert.deepEqual(refused.calls.map((call) => call.headers.authorization), ["Bearer ig-user-token", "Bearer ig-page-token", "Bearer ig-user-token", "Bearer ig-page-token"]);
    assert.equal(entry.connected, true);
  });
});

test("a used-up quota, a processing ERROR and an off-host upload URI stop before anything is posted", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const post = samplePost({ visibility: "public" });
    const full = createFakeFetch([quotaRoute(50)]);
    await assert.rejects(publisher(environment, full).publish({ platform: "instagram", video, post }), (error) => error.kind === "rate_limited" && /50 of 50/.test(error.message));
    const broken = createFakeFetch([quotaRoute(), containerRoute, uploadRoute, statusRoute("ERROR")]);
    await assert.rejects(publisher(environment, broken).publish({ platform: "instagram", video, post }), /could not process the Reel \(ERROR: Error: 2207026\); nothing was posted/);
    assert.equal(broken.calls.some((call) => call.url.endsWith("/media_publish")), false);
    const offHost = createFakeFetch([quotaRoute(), { match: at(`/${IG}/media`), reply: () => ({ json: { id: "90001", uri: "https://upload.evil.example/x" } }) }]);
    await assert.rejects(publisher(environment, offHost).publish({ platform: "instagram", video, post }), /Refusing the Instagram upload URI/);
  });
});

test("media_publish that fails without a clear answer is not repeated and says to check the app", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([quotaRoute(), containerRoute, uploadRoute, statusRoute("FINISHED"), { match: at(`/${IG}/media_publish`), reply: () => new TypeError("socket hang up") }]);
    await assert.rejects(publisher(environment, fetchImpl).publish({ platform: "instagram", video, post: samplePost({ visibility: "public" }) }), (error) =>
      error.retryable === false && /may still have posted, check the Instagram app/.test(error.message));
    assert.equal(fetchImpl.calls.filter((call) => call.url.endsWith("/media_publish")).length, 1);
  });
});

test("Graph error codes map to kinds and never carry the token", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const denied = createFakeFetch([quotaRoute(), { match: at(`/${IG}/media`), reply: () => ({ status: 403, json: { error: { message: "Application does not have permission for this action ig-user-token", code: 10, fbtrace_id: "T2" } } }) }]);
    await assert.rejects(publisher(environment, denied).publish({ platform: "instagram", video, post: samplePost({ visibility: "public" }) }), (error) =>
      error.kind === "permission_denied" && /fbtrace_id T2/.test(error.message) && !error.message.includes("ig-user-token"));
  });
});

test("the dry-run plan lists the exact requests for each platform; Instagram private is skipped", () => {
  const settings = readDirectPublishingSettings({ HOME: "/home/owner" });
  const video = { fileName: "clip.mp4", sizeBytes: 1234 };
  assert.deepEqual(planDirectPublish("instagram", samplePost(), video, settings), { skipped: "not uploaded: Instagram's API has no private or draft Reels, so only a public post is possible" });
  const instagram = planDirectPublish("instagram", samplePost({ visibility: "public" }), video, settings);
  assert.deepEqual(instagram.requests[1], { method: "POST", url: `${BASE}/<ig-user-id from the connection>/media`, body: buildReelContainer(samplePost({ visibility: "public" })) });
  assert.deepEqual(planDirectPublish("tiktok", samplePost(), video, settings).requests.map((request) => request.url), [
    "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/", "<upload_url from the init answer>", "https://open.tiktokapis.com/v2/post/publish/status/fetch/",
  ]);
  assert.equal(planDirectPublish("youtube", samplePost(), video, settings).requests[0].body.status.privacyStatus, "private");
  assert.throws(() => readDirectPublishingSettings({ SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE: "public" }), { kind: "invalid_input" });
});

test("check: every platform not connected is reported, not thrown", async () => {
  await withSocialFolder(async ({ environment }) => {
    const report = await publisher(environment, createFakeFetch([])).check({ platforms: ["youtube", "tiktok", "instagram"] });
    assert.deepEqual(report.map((entry) => [entry.platform, entry.connected, entry.ready]), [["youtube", false, false], ["tiktok", false, false], ["instagram", false, false]]);
    assert.match(report[0].problems[0], /not connected: run the connect command for youtube/);
  });
});
