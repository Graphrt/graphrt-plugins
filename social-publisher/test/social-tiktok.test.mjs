import { test } from "node:test";
import assert from "node:assert/strict";
import { createDirectPublisher } from "../lib/social-publisher.mjs";
import { buildTikTokPostInfo, tiktokChunkPlan, tiktokFlow } from "../lib/social-tiktok.mjs";
import { createFakeFetch, createInstantSleep, HOUR_AGO, NOW, samplePost, saveConnections, VIDEO_BYTES, withSocialFolder } from "./social-test-helpers.mjs";

const API = "https://open.tiktokapis.com/v2";
const UPLOAD_URL = "https://open-upload.tiktokapis.com/video/?upload_id=u1&upload_token=t1";
const OK = { code: "ok", message: "", log_id: "L0" };
const route = (path, reply, once = false) => ({ match: (call) => call.url === `${API}${path}`, reply, once });
const uploadRoute = { match: (call) => call.url === UPLOAD_URL, reply: () => ({ status: 201, json: {} }) };
const initReply = () => ({ json: { data: { publish_id: "v_pub_1", upload_url: UPLOAD_URL }, error: OK } });
const statusRoute = (status, extra = {}) => route("/post/publish/status/fetch/", () => ({ json: { data: { status, ...extra }, error: OK } }));
const creatorRoute = (options) => route("/post/publish/creator_info/query/", () => ({ json: { data: { creator_username: "creator", privacy_level_options: options, comment_disabled: false, duet_disabled: true, stitch_disabled: false, max_video_post_duration_sec: 600 }, error: OK } }));

function publisher(environment, fetchImpl, extraEnvironment = {}) {
  return createDirectPublisher({ environment: { ...environment, ...extraEnvironment }, fetchImpl, sleep: createInstantSleep(), now: () => NOW });
}

test("chunk plan and flow: small files are one chunk; private is an inbox draft unless self_only", () => {
  assert.deepEqual(tiktokChunkPlan(1000), { chunkSize: 1000, totalChunkCount: 1 });
  assert.deepEqual(tiktokChunkPlan(64 * 1048576), { chunkSize: 64 * 1048576, totalChunkCount: 1 });
  assert.deepEqual(tiktokChunkPlan(100 * 1048576 + 5), { chunkSize: 10 * 1048576, totalChunkCount: 10 });
  assert.deepEqual(tiktokFlow("private"), { flow: "inbox", privacyLevel: null });
  assert.deepEqual(tiktokFlow("private", "self_only"), { flow: "direct", privacyLevel: "SELF_ONLY" });
  assert.deepEqual(tiktokFlow("public", "draft"), { flow: "direct", privacyLevel: "PUBLIC_TO_EVERYONE" });
  assert.deepEqual(buildTikTokPostInfo(samplePost({ tiktokInteractions: ["comment", "duet"] }), "SELF_ONLY", { duet_disabled: true }), {
    title: "Short answer.\n\n#onion #science", privacy_level: "SELF_ONLY", disable_comment: false, disable_duet: true, disable_stitch: true, is_aigc: true,
  });
});

test("private (default): inbox init with FILE_UPLOAD, one chunk PUT without the token, status until SEND_TO_USER_INBOX", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([
      route("/post/publish/inbox/video/init/", initReply), uploadRoute,
      route("/post/publish/status/fetch/", () => ({ json: { data: { status: "PROCESSING_UPLOAD" }, error: OK } }), true),
      statusRoute("SEND_TO_USER_INBOX"),
    ]);
    const outcome = await publisher(environment, fetchImpl).publish({ platform: "tiktok", video, post: samplePost() });
    const [init, put, status] = fetchImpl.calls;
    assert.equal(init.headers.authorization, "Bearer tt-access-1");
    assert.deepEqual(init.json, { source_info: { source: "FILE_UPLOAD", video_size: VIDEO_BYTES.length, chunk_size: VIDEO_BYTES.length, total_chunk_count: 1 } });
    assert.deepEqual([put.method, put.headers["content-range"], put.headers["content-type"], put.headers.authorization], ["PUT", `bytes 0-${VIDEO_BYTES.length - 1}/${VIDEO_BYTES.length}`, "video/mp4", undefined]);
    assert.deepEqual(status.json, { publish_id: "v_pub_1" });
    assert.equal(fetchImpl.calls.length, 4);
    assert.deepEqual([outcome.status, outcome.id, outcome.privacy_level], ["uploaded", "v_pub_1", null]);
    assert.match(outcome.note, /inbox as a draft/);
  });
});

test("self_only: creator_info first, then a Direct Post with SELF_ONLY and interactions off", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([creatorRoute(["FOLLOWER_OF_CREATOR", "MUTUAL_FOLLOW_FRIENDS", "SELF_ONLY"]), route("/post/publish/video/init/", initReply), uploadRoute, statusRoute("PUBLISH_COMPLETE")]);
    const outcome = await publisher(environment, fetchImpl, { SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE: "self_only" }).publish({ platform: "tiktok", video, post: samplePost() });
    assert.equal(fetchImpl.calls[0].body, undefined);
    assert.deepEqual(fetchImpl.calls[1].json.post_info, { title: "Short answer.\n\n#onion #science", privacy_level: "SELF_ONLY", disable_comment: true, disable_duet: true, disable_stitch: true, is_aigc: true });
    assert.deepEqual([outcome.status, outcome.privacy_level], ["uploaded", "SELF_ONLY"]);
  });
});

test("an unaudited app asked to post publicly is refused before anything is uploaded, with the reason", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([creatorRoute(["SELF_ONLY"])]);
    await assert.rejects(publisher(environment, fetchImpl).publish({ platform: "tiktok", video, post: samplePost({ visibility: "public" }) }), (error) =>
      error.kind === "permission_denied" && /does not offer PUBLIC_TO_EVERYONE/.test(error.message) && /audited/.test(error.message));
    assert.equal(fetchImpl.calls.length, 1);
    const atInit = createFakeFetch([creatorRoute(["PUBLIC_TO_EVERYONE", "SELF_ONLY"]), route("/post/publish/video/init/", () => ({ status: 403, json: { data: {}, error: { code: "unaudited_client_can_only_post_to_private_accounts", message: "", log_id: "L9" } } }))]);
    await assert.rejects(publisher(environment, atInit).publish({ platform: "tiktok", video, post: samplePost({ visibility: "public" }) }), (error) =>
      error.kind === "permission_denied" && /may post only SELF_ONLY/.test(error.message) && /log_id L9/.test(error.message));
    assert.equal(atInit.calls.some((call) => call.url === UPLOAD_URL), false);
  });
});

test("a public post from an audited app is published; TikTok's post id is used once it is public", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([creatorRoute(["PUBLIC_TO_EVERYONE", "SELF_ONLY"]), route("/post/publish/video/init/", initReply), uploadRoute, statusRoute("PUBLISH_COMPLETE", { publicaly_available_post_id: [7300000001] })]);
    const outcome = await publisher(environment, fetchImpl).publish({ platform: "tiktok", video, post: samplePost({ visibility: "public", tiktokInteractions: ["comment"] }) });
    assert.equal(fetchImpl.calls[1].json.post_info.privacy_level, "PUBLIC_TO_EVERYONE");
    assert.equal(fetchImpl.calls[1].json.post_info.disable_comment, false);
    assert.deepEqual([outcome.status, outcome.id], ["published", "7300000001"]);
  });
});

test("an expired access token is refreshed under the lock and the rotated refresh token is saved", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store, { tiktok: { access_token_expires_at: HOUR_AGO } });
    const fetchImpl = createFakeFetch([
      route("/oauth/token/", () => ({ json: { access_token: "tt-access-2", expires_in: 7200, refresh_token: "tt-refresh-2", refresh_expires_in: 15552000, open_id: "open-1" } })),
      route("/post/publish/inbox/video/init/", initReply), uploadRoute, statusRoute("SEND_TO_USER_INBOX"),
    ]);
    await publisher(environment, fetchImpl).publish({ platform: "tiktok", video, post: samplePost() });
    assert.deepEqual(fetchImpl.calls[0].form, { client_key: "test-tiktok-key", client_secret: "test-tiktok-secret", grant_type: "refresh_token", refresh_token: "tt-refresh-1" });
    assert.equal(fetchImpl.calls[1].headers.authorization, "Bearer tt-access-2");
    const saved = await store.read("tiktok");
    assert.deepEqual([saved.access_token, saved.refresh_token], ["tt-access-2", "tt-refresh-2"]);
  });
});

test("access_token_invalid inside the answer refreshes once; a second refusal is an auth_error", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const invalid = () => ({ status: 401, json: { error: { code: "access_token_invalid", message: "The access token is invalid or not found in the request.", log_id: "L2" } } });
    const fetchImpl = createFakeFetch([
      route("/oauth/token/", () => ({ json: { access_token: "tt-access-2", expires_in: 7200, refresh_token: "tt-refresh-2" } })),
      route("/post/publish/inbox/video/init/", invalid),
    ]);
    await assert.rejects(publisher(environment, fetchImpl).publish({ platform: "tiktok", video, post: samplePost() }), { kind: "auth_error" });
    assert.deepEqual(fetchImpl.calls.map((call) => call.url.replace(API, "")), ["/post/publish/inbox/video/init/", "/oauth/token/", "/post/publish/inbox/video/init/"]);
  });
});

test("rate limits, a failed processing and an upload URL off TikTok's hosts", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const pending = createFakeFetch([route("/post/publish/inbox/video/init/", () => ({ status: 403, json: { error: { code: "spam_risk_too_many_pending_share", message: "", log_id: "L3" } } }))]);
    await assert.rejects(publisher(environment, pending).publish({ platform: "tiktok", video, post: samplePost() }), (error) => error.kind === "rate_limited" && /five drafts/.test(error.message));
    const failed = createFakeFetch([route("/post/publish/inbox/video/init/", initReply), uploadRoute, statusRoute("FAILED", { fail_reason: "file_format_check_failed" })]);
    await assert.rejects(publisher(environment, failed).publish({ platform: "tiktok", video, post: samplePost() }), /could not process the video: file_format_check_failed/);
    const offHost = createFakeFetch([route("/post/publish/inbox/video/init/", () => ({ json: { data: { publish_id: "p", upload_url: "https://upload.evil.example/x" }, error: OK } }))]);
    await assert.rejects(publisher(environment, offHost).publish({ platform: "tiktok", video, post: samplePost() }), /Refusing the TikTok upload URL/);
    const expiredUrl = createFakeFetch([route("/post/publish/inbox/video/init/", initReply), { match: (call) => call.url === UPLOAD_URL, reply: () => ({ status: 403, json: {} }) }]);
    await assert.rejects(publisher(environment, expiredUrl).publish({ platform: "tiktok", video, post: samplePost() }), /upload URL expired.*nothing was posted/);
  });
});

test("check: the account, the privacy levels a direct post may use, and a note when public posting is impossible", async () => {
  await withSocialFolder(async ({ environment, store }) => {
    await saveConnections(store, { youtube: false, instagram: false });
    const fetchImpl = createFakeFetch([
      { match: (call) => call.url === `${API}/user/info/?fields=open_id,display_name`, reply: () => ({ json: { data: { user: { open_id: "open-1", display_name: "Creator" } }, error: OK } }) },
      creatorRoute(["SELF_ONLY"]),
    ]);
    const [entry] = await publisher(environment, fetchImpl).check({ platforms: ["tiktok"] });
    assert.deepEqual([entry.ready, entry.account, entry.privacy_level_options], [true, { id: "open-1", name: "Creator" }, ["SELF_ONLY"]]);
    assert.match(entry.notes.join(), /public posts are not possible now/);
    assert.equal(entry.private_means, "sent to your TikTok inbox as a draft (you finish and post it in the app)");
  });
});
