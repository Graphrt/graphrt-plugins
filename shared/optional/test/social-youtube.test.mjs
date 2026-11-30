import { test } from "node:test";
import assert from "node:assert/strict";
import { createDirectPublisher } from "../lib/social-publisher.mjs";
import { buildYouTubeMetadata, nextOffsetFromRange, YOUTUBE_CHUNK_BYTES } from "../lib/social-youtube.mjs";
import { createFakeFetch, createInstantSleep, HOUR_AGO, NOW, samplePost, saveConnections, VIDEO_BYTES, withSocialFolder } from "./social-test-helpers.mjs";

const INIT_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status";
const SESSION_URL = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=session-1";
const isInit = (call) => call.method === "POST" && call.url === INIT_URL;
const isSession = (call) => call.method === "PUT" && call.url === SESSION_URL;
const initReply = () => ({ status: 200, json: {}, headers: { location: SESSION_URL } });

function publisher(environment, fetchImpl, sleep = createInstantSleep()) {
  return createDirectPublisher({ environment, fetchImpl, sleep, now: () => NOW });
}

test("metadata: private by default, #Shorts added, not made for kids, AI disclosure follows the post", () => {
  assert.deepEqual(buildYouTubeMetadata(samplePost()), {
    snippet: { title: "Why onions sting", description: "Short answer.\n\n#onion #science #Shorts", tags: ["onion", "science"], categoryId: "27" },
    status: { privacyStatus: "private", selfDeclaredMadeForKids: false, containsSyntheticMedia: true },
  });
  assert.equal(buildYouTubeMetadata(samplePost({ visibility: "public", aiGenerated: false })).status.privacyStatus, "public");
  assert.deepEqual([nextOffsetFromRange("bytes=0-524287"), nextOffsetFromRange(null)], [524288, 0]);
});

test("a private upload: resumable session, then the bytes with Content-Range; the outcome links the Short", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([
      { match: isInit, reply: initReply },
      { match: isSession, reply: () => ({ status: 200, json: { id: "vid123", status: { privacyStatus: "private" } } }) },
    ]);
    const outcome = await publisher(environment, fetchImpl).publish({ platform: "youtube", video, post: samplePost() });
    const [init, put] = fetchImpl.calls;
    assert.deepEqual([init.headers.authorization, init.headers["x-upload-content-length"], init.headers["x-upload-content-type"]], ["Bearer yt-access-1", String(VIDEO_BYTES.length), "video/mp4"]);
    assert.deepEqual(init.json, buildYouTubeMetadata(samplePost()));
    assert.deepEqual([put.headers["content-range"], put.headers["content-type"], put.headers.authorization], [`bytes 0-${VIDEO_BYTES.length - 1}/${VIDEO_BYTES.length}`, "video/mp4", "Bearer yt-access-1"]);
    assert.deepEqual(Buffer.from(put.body), VIDEO_BYTES);
    assert.deepEqual(outcome, { platform: "youtube", status: "uploaded", visibility: "private", id: "vid123", url: "https://youtube.com/shorts/vid123", note: "uploaded as a private video (only you see it in YouTube Studio)" });
  });
});

test("an expired access token is refreshed first and saved; the refresh uses the client file's credentials", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store, { youtube: { access_token_expires_at: HOUR_AGO } });
    const fetchImpl = createFakeFetch([
      { match: (call) => call.url === "https://oauth2.googleapis.com/token", reply: () => ({ json: { access_token: "yt-access-2", expires_in: 3599 } }) },
      { match: isInit, reply: initReply },
      { match: isSession, reply: () => ({ status: 201, json: { id: "vid9" } }) },
    ]);
    await publisher(environment, fetchImpl).publish({ platform: "youtube", video, post: samplePost() });
    assert.deepEqual(fetchImpl.calls[0].form, { client_id: "test-client.apps.example", client_secret: "test-google-secret", refresh_token: "yt-refresh-1", grant_type: "refresh_token" });
    assert.equal(fetchImpl.calls[1].headers.authorization, "Bearer yt-access-2");
    const saved = await store.read("youtube");
    assert.deepEqual([saved.access_token, saved.refresh_token, saved.access_token_expires_at], ["yt-access-2", "yt-refresh-1", new Date(NOW + 3599000).toISOString()]);
  });
});

test("a 401 on the session start refreshes once and tries again", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const fetchImpl = createFakeFetch([
      { match: isInit, once: true, reply: () => ({ status: 401, json: { error: { code: 401, message: "Invalid Credentials", errors: [{ reason: "authError" }] } } }) },
      { match: (call) => call.url === "https://oauth2.googleapis.com/token", reply: () => ({ json: { access_token: "yt-access-2", expires_in: 3599 } }) },
      { match: isInit, reply: initReply },
      { match: isSession, reply: () => ({ status: 200, json: { id: "v" } }) },
    ]);
    await publisher(environment, fetchImpl).publish({ platform: "youtube", video, post: samplePost() });
    assert.deepEqual(fetchImpl.calls.map((call) => call.headers.authorization ?? "token request"), ["Bearer yt-access-1", "token request", "Bearer yt-access-2", "Bearer yt-access-2"]);
  });
});

test("a dropped connection mid-upload asks how far it got and resumes from there", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    let puts = 0;
    const fetchImpl = createFakeFetch([
      { match: isInit, reply: initReply },
      { match: isSession, reply: (call) => {
        puts += 1;
        if (puts === 1) return new TypeError("socket hang up");
        if (call.headers["content-range"] === `bytes */${VIDEO_BYTES.length}`) return { status: 308, headers: { range: "bytes=0-9" } };
        return { status: 200, json: { id: "resumed" } };
      } },
    ]);
    const sleep = createInstantSleep();
    const outcome = await publisher(environment, fetchImpl, sleep).publish({ platform: "youtube", video, post: samplePost() });
    const ranges = fetchImpl.calls.filter(isSession).map((call) => call.headers["content-range"]);
    assert.deepEqual(ranges, [`bytes 0-${VIDEO_BYTES.length - 1}/${VIDEO_BYTES.length}`, `bytes */${VIDEO_BYTES.length}`, `bytes 10-${VIDEO_BYTES.length - 1}/${VIDEO_BYTES.length}`]);
    assert.deepEqual(Buffer.from(fetchImpl.calls.at(-1).body), VIDEO_BYTES.subarray(10));
    assert.equal(outcome.id, "resumed");
    assert.equal(sleep.waits.length, 1);
  });
});

test("quota, an expired session and a session on another host are clear errors; nothing is published", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await saveConnections(store);
    const quota = createFakeFetch([{ match: isInit, reply: () => ({ status: 403, json: { error: { code: 403, message: "The request cannot be completed because you have exceeded your quota.", errors: [{ reason: "quotaExceeded" }] } } }) }]);
    await assert.rejects(publisher(environment, quota).publish({ platform: "youtube", video, post: samplePost() }), (error) => error.kind === "rate_limited" && error.retryable === false && /quotaExceeded/.test(error.message));
    assert.equal(quota.calls.length, 1);
    const expired = createFakeFetch([{ match: isInit, reply: initReply }, { match: isSession, reply: () => ({ status: 404, json: {} }) }]);
    await assert.rejects(publisher(environment, expired).publish({ platform: "youtube", video, post: samplePost() }), /session expired; nothing was published/);
    const offHost = createFakeFetch([{ match: isInit, reply: () => ({ status: 200, json: {}, headers: { location: "https://evil.example/upload" } }) }]);
    await assert.rejects(publisher(environment, offHost).publish({ platform: "youtube", video, post: samplePost() }), /Refusing the YouTube upload session/);
    assert.equal(offHost.calls.length, 1);
  });
});

test("a revoked connection says to connect again; a never-connected one says how to connect", async () => {
  await withSocialFolder(async ({ environment, store, video }) => {
    await assert.rejects(publisher(environment, createFakeFetch([])).publish({ platform: "youtube", video, post: samplePost() }), (error) => error.kind === "setup_required" && /connect command for youtube/.test(error.message));
    await saveConnections(store, { youtube: { access_token_expires_at: HOUR_AGO } });
    const revoked = createFakeFetch([{ match: () => true, reply: () => ({ status: 400, json: { error: "invalid_grant", error_description: "Token has been expired or revoked." } }) }]);
    await assert.rejects(publisher(environment, revoked).publish({ platform: "youtube", video, post: samplePost() }), (error) => error.kind === "auth_error" && /yt-refresh-1/.test(error.message) === false);
  });
});

test("a video larger than one chunk goes up in 8 MiB pieces", async () => {
  await withSocialFolder(async ({ environment, store, folder }) => {
    await saveConnections(store);
    const { writeFile } = await import("node:fs/promises");
    const size = YOUTUBE_CHUNK_BYTES + 1000;
    await writeFile(`${folder}/big.mp4`, Buffer.alloc(size, 1));
    const fetchImpl = createFakeFetch([
      { match: isInit, reply: initReply },
      { match: (call) => isSession(call) && call.headers["content-range"].startsWith("bytes 0-"), reply: () => ({ status: 308, headers: { range: `bytes=0-${YOUTUBE_CHUNK_BYTES - 1}` } }) },
      { match: isSession, reply: () => ({ status: 201, json: { id: "big" } }) },
    ]);
    await publisher(environment, fetchImpl).publish({ platform: "youtube", video: { path: `${folder}/big.mp4`, fileName: "big.mp4", sizeBytes: size }, post: samplePost() });
    assert.deepEqual(fetchImpl.calls.filter(isSession).map((call) => call.headers["content-range"]), [`bytes 0-${YOUTUBE_CHUNK_BYTES - 1}/${size}`, `bytes ${YOUTUBE_CHUNK_BYTES}-${size - 1}/${size}`]);
  });
});

test("check: names the channel, flags a missing upload scope", async () => {
  await withSocialFolder(async ({ environment, store }) => {
    await saveConnections(store, { tiktok: false, instagram: false, youtube: { scope: "https://www.googleapis.com/auth/youtube.readonly" } });
    const fetchImpl = createFakeFetch([{ match: (call) => call.url === "https://www.googleapis.com/youtube/v3/channels?part=snippet&mine=true", reply: () => ({ json: { items: [{ id: "UC1", snippet: { title: "My Channel" } }] } }) }]);
    const [entry] = await publisher(environment, fetchImpl).check({ platforms: ["youtube"] });
    assert.deepEqual([entry.connected, entry.ready, entry.account], [true, false, { id: "UC1", name: "My Channel" }]);
    assert.match(entry.problems.join(), /lacks the youtube.upload scope/);
  });
});
