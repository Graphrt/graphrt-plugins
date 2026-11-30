import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertStorageUrl } from "../lib/publishers/composio.mjs";
import { buildPostText } from "../lib/publishers/platforms.mjs";
import { describeOutcome } from "../operations/publish.mjs";
import { AS_NODE, AS_TOOL, createRoutingFetch, createRunner, withFolder } from "./helpers.mjs";

const VIDEO_BYTES = Buffer.from("pretend this is an mp4");
const STORAGE_URL = "https://composio-files.s3.us-east-1.amazonaws.com/upload/abc?X-Amz-Signature=sig";
const COMPOSIO = { SHORT_VIDEO_PUBLISHER: "composio" };
const LIVE = { SHORT_VIDEO_PUBLISH_DRY_RUN: "0", COMPOSIO_API_KEY: "test-composio-key", ...COMPOSIO };

/** Composio answering every call: upload ticket, storage PUT, tool executions (by slug), listings and schemas. */
function composioRoutes({ executeReplies = {}, uploadUrl = STORAGE_URL } = {}) {
  return [
    { match: (url) => url === "https://backend.composio.dev/api/v3.1/files/upload/request", reply: () => ({ json: { id: "req_file_1", key: "uploads/v.mp4", new_presigned_url: uploadUrl, metadata: { storage_backend: "s3" } } }) },
    { match: (url) => url.startsWith("https://composio-files.s3"), reply: () => ({ status: 200, json: {} }) },
    {
      match: (url) => url.startsWith("https://backend.composio.dev/api/v3.1/tools/execute/"),
      reply: (call) => {
        const slug = call.url.split("/").pop();
        return executeReplies[slug] ?? { json: { successful: true, error: null, data: { id: `${slug.toLowerCase()}-id` }, log_id: "log_1" } };
      },
    },
  ];
}

async function withVideo(work) {
  return withFolder(async (folder) => {
    const video = join(folder, "fakta-unik-20261129-000000-abcdef12.mp4");
    await writeFile(video, VIDEO_BYTES);
    return work(folder, video);
  });
}

const publishArguments = (video, extra = {}) => ({ niche: "fakta-unik", video, video_title: "Kenapa Bawang Bikin Mata Perih?", caption: "Penjelasan singkat.", hashtags: ["#bawang", "sains"], ...extra });

test("the Composio dry run posts nothing, needs no key, and shows the exact tool calls", async () => {
  await withVideo(async (folder, video) => {
    const fetchImpl = createRoutingFetch([]);
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, ...COMPOSIO }, { fetchImpl })("publish_video", publishArguments(video), AS_NODE);
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(result.data.dry_run, true);
    assert.equal(result.data.publisher, "dry_run");
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status]), [["youtube", "dry_run"], ["tiktok", "dry_run"], ["instagram", "skipped"]]);
    const [youtube, tiktok] = result.data.results;
    assert.deepEqual(youtube.would_call, [{ tool: "YOUTUBE_UPLOAD_VIDEO", arguments: {
      title: "Kenapa Bawang Bikin Mata Perih?", description: "Penjelasan singkat.\n\n#bawang #sains #Shorts", categoryId: "27", tags: ["bawang", "sains"], privacyStatus: "private",
      videoFilePath: { name: "fakta-unik-20261129-000000-abcdef12.mp4", mimetype: "video/mp4", s3key: "<set by the upload>" },
    } }]);
    assert.deepEqual(tiktok.would_call[0].arguments.publish, false);
    assert.equal(tiktok.would_call[0].arguments.privacy_level, "SELF_ONLY");
    assert.equal(result.data.summary, "YouTube: simulasi, tidak ada yang diunggah\nTikTok: simulasi, tidak ada yang diunggah\nInstagram: dilewati: API Instagram tidak punya Reels privat atau draf");
  });
});

test("live private publish: one upload ticket and storage PUT per platform, then the tool; YouTube private, TikTok draft, Instagram skipped", async () => {
  await withVideo(async (folder, video) => {
    const fetchImpl = createRoutingFetch(composioRoutes());
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, ...LIVE, COMPOSIO_USER_ID: "owner-1", COMPOSIO_ACCOUNT_IDS: "tiktok=ca_tiktok" }, { fetchImpl })("publish_video", publishArguments(video), AS_NODE);
    assert.deepEqual(fetchImpl.calls.map((call) => `${call.method} ${call.url.split("?")[0]}`), [
      "POST https://backend.composio.dev/api/v3.1/files/upload/request",
      "PUT https://composio-files.s3.us-east-1.amazonaws.com/upload/abc",
      "POST https://backend.composio.dev/api/v3.1/tools/execute/YOUTUBE_UPLOAD_VIDEO",
      "POST https://backend.composio.dev/api/v3.1/files/upload/request",
      "PUT https://composio-files.s3.us-east-1.amazonaws.com/upload/abc",
      "POST https://backend.composio.dev/api/v3.1/tools/execute/TIKTOK_UPLOAD_VIDEO",
    ]);
    const [ticket, put, youtube, , , tiktok] = fetchImpl.calls;
    assert.equal(ticket.headers["x-api-key"], "test-composio-key");
    assert.deepEqual(ticket.json, { toolkit_slug: "youtube", tool_slug: "YOUTUBE_UPLOAD_VIDEO", filename: "fakta-unik-20261129-000000-abcdef12.mp4", mimetype: "video/mp4", md5: createHash("md5").update(VIDEO_BYTES).digest("hex") });
    // The storage host never sees the Composio key.
    assert.equal(JSON.stringify(put.headers).includes("test-composio-key"), false);
    assert.deepEqual(Buffer.from(put.body), VIDEO_BYTES);
    assert.deepEqual(youtube.json, {
      user_id: "owner-1",
      arguments: {
        title: "Kenapa Bawang Bikin Mata Perih?", description: "Penjelasan singkat.\n\n#bawang #sains #Shorts", categoryId: "27", tags: ["bawang", "sains"], privacyStatus: "private",
        videoFilePath: { name: "fakta-unik-20261129-000000-abcdef12.mp4", mimetype: "video/mp4", s3key: "uploads/v.mp4" },
      },
    });
    assert.deepEqual(tiktok.json, {
      user_id: "owner-1", connected_account_id: "ca_tiktok",
      arguments: { file_to_upload: { name: "fakta-unik-20261129-000000-abcdef12.mp4", mimetype: "video/mp4", s3key: "uploads/v.mp4" }, caption: "Penjelasan singkat.\n\n#bawang #sains", publish: false, privacy_level: "SELF_ONLY", is_aigc: true },
    });
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status, entry.id, entry.url]), [
      ["youtube", "uploaded", "youtube_upload_video-id", "https://youtube.com/shorts/youtube_upload_video-id"],
      ["tiktok", "uploaded", "tiktok_upload_video-id", null],
      ["instagram", "skipped", null, null],
    ]);
    assert.equal(result.data.failed, 0);
    assert.equal(describeOutcome(result.data.results[0], "en"), "YouTube: uploaded as a private video (YouTube Studio) https://youtube.com/shorts/youtube_upload_video-id");
  });
});

test("live public publish from a node: Instagram makes the Reel container then publishes it with its id", async () => {
  await withVideo(async (folder, video) => {
    const fetchImpl = createRoutingFetch(composioRoutes({ executeReplies: { INSTAGRAM_POST_IG_USER_MEDIA: { json: { successful: true, data: { response_data: { id: "container-9" } } } } } }));
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, ...LIVE, SHORT_VIDEO_INSTAGRAM_USER_ID: "1789" }, { fetchImpl })("publish_video", publishArguments(video, { platforms: ["instagram"], visibility: "public" }), AS_NODE);
    const executes = fetchImpl.calls.filter((call) => call.url.includes("/tools/execute/"));
    assert.deepEqual(executes.map((call) => [call.url.split("/").pop(), call.json.arguments]), [
      ["INSTAGRAM_POST_IG_USER_MEDIA", { ig_user_id: "1789", media_type: "REELS", video_file: { name: "fakta-unik-20261129-000000-abcdef12.mp4", mimetype: "video/mp4", s3key: "uploads/v.mp4" }, caption: "Penjelasan singkat.\n\n#bawang #sains", share_to_feed: true }],
      ["INSTAGRAM_POST_IG_USER_MEDIA_PUBLISH", { ig_user_id: "1789", creation_id: "container-9" }],
    ]);
    assert.deepEqual([result.data.results[0].status, result.data.results[0].id], ["published", "instagram_post_ig_user_media_publish-id"]);
  });
});

test("one platform failing does not stop the next; the failure says where to check", async () => {
  await withVideo(async (folder, video) => {
    const fetchImpl = createRoutingFetch(composioRoutes({ executeReplies: { YOUTUBE_UPLOAD_VIDEO: { status: 502, json: { error: { message: "bad gateway" } } } } }));
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, ...LIVE }, { fetchImpl })("publish_video", publishArguments(video, { platforms: ["youtube", "tiktok"] }), AS_NODE);
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status]), [["youtube", "failed"], ["tiktok", "uploaded"]]);
    assert.match(result.data.results[0].note, /may still have posted, check YouTube Studio/);
    assert.equal(result.data.failed, 1);
    // The YouTube tool call was sent once: never retried after an unknown outcome.
    assert.equal(fetchImpl.calls.filter((call) => call.url.endsWith("/YOUTUBE_UPLOAD_VIDEO")).length, 1);
    const unsuccessful = createRoutingFetch(composioRoutes({ executeReplies: { TIKTOK_UPLOAD_VIDEO: { json: { successful: false, error: "scope missing", log_id: "log_7" } } } }));
    const second = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, ...LIVE }, { fetchImpl: unsuccessful })("publish_video", publishArguments(video, { platforms: ["tiktok"] }), AS_NODE);
    assert.match(second.data.results[0].note, /TIKTOK_UPLOAD_VIDEO failed: scope missing \(Composio log log_7\)/);
  });
});

test("a refused key stops publishing at once; a missing key is an auth_error", async () => {
  await withVideo(async (folder, video) => {
    const fetchImpl = createRoutingFetch([{ match: () => true, reply: () => ({ status: 401, json: { error: { message: "Invalid API key: tes**-key" } } }) }]);
    await assert.rejects(createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, ...LIVE }, { fetchImpl })("publish_video", publishArguments(video), AS_NODE), (error) => error.kind === "auth_error" && /Invalid API key: \[redacted\]/.test(error.message) && !error.message.includes("tes**"));
    assert.equal(fetchImpl.calls.length, 1);
    await assert.rejects(createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, SHORT_VIDEO_PUBLISH_DRY_RUN: "0", ...COMPOSIO }, { fetchImpl })("publish_video", publishArguments(video), AS_NODE), { kind: "auth_error" });
  });
});

test("an upload URL off the known storage hosts is refused before the video leaves", async () => {
  await withVideo(async (folder, video) => {
    const fetchImpl = createRoutingFetch(composioRoutes({ uploadUrl: "https://attacker.example/upload" }));
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, ...LIVE }, { fetchImpl })("publish_video", publishArguments(video, { platforms: ["youtube"] }), AS_NODE);
    assert.match(result.data.results[0].note, /not a known storage host/);
    assert.equal(fetchImpl.calls.some((call) => call.url.startsWith("https://attacker.example")), false);
  });
  for (const url of ["http://bucket.s3.amazonaws.com/x", "https://user:pw@bucket.s3.amazonaws.com/x", "https://amazonaws.com.evil.io/x", "not a url"]) assert.throws(() => assertStorageUrl(url), { kind: "api_error" }, url);
  assertStorageUrl("https://acct.blob.core.windows.net/c/x?sig=1");
});

test("agents need the opt-in to publish, can never post publicly, and only send .mp4 files from the allowed folders", async () => {
  await withVideo(async (folder, video) => {
    const runOperation = createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl: createRoutingFetch([]) });
    await assert.rejects(runOperation("publish_video", publishArguments(video), AS_TOOL), { kind: "permission_denied" });
    const allowed = createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder, SHORT_VIDEO_TOOL_ALLOW_PUBLISH: "1" }, { fetchImpl: createRoutingFetch([]) });
    await assert.rejects(allowed("publish_video", publishArguments(video, { visibility: "public" }), AS_TOOL), /only publish privately/);
    assert.equal((await allowed("publish_video", publishArguments(video), AS_TOOL)).data.dry_run, true);
    await writeFile(join(folder, "notes.txt"), "x");
    await assert.rejects(allowed("publish_video", publishArguments(join(folder, "notes.txt")), AS_TOOL), { kind: "invalid_input" });
    await assert.rejects(allowed("publish_video", publishArguments("/etc/hostname"), AS_TOOL), { kind: "not_found" });
    await assert.rejects(allowed("publish_video", publishArguments(video, { hashtags: ["no spaces allowed"] }), AS_TOOL), /not a hashtag/);
  });
});

test("Composio: check_publishing without a key says publishing is a dry run; with one it checks accounts and live tool schemas", async () => {
  const noKey = await createRunner({ ...COMPOSIO }, { fetchImpl: createRoutingFetch([]) })("check_publishing", {}, AS_TOOL);
  assert.deepEqual([noKey.data.ready, noKey.data.composio_key, noKey.data.dry_run], [false, false, true]);
  const fetchImpl = createRoutingFetch([
    { match: (url) => url.includes("/connected_accounts") && url.includes("toolkit_slugs=youtube"), reply: () => ({ json: { items: [{ id: "ca_yt", status: "ACTIVE" }] } }) },
    { match: (url) => url.includes("/connected_accounts"), reply: () => ({ json: { items: [] } }) },
    { match: (url) => url.endsWith("/tools/YOUTUBE_UPLOAD_VIDEO"), reply: () => ({ json: { input_parameters: { properties: Object.fromEntries(["title", "description", "categoryId", "tags", "privacyStatus", "videoFilePath"].map((name) => [name, {}])) } } }) },
    { match: (url) => url.endsWith("/tools/TIKTOK_UPLOAD_VIDEO"), reply: () => ({ json: { input_parameters: { properties: { file_to_upload: {}, caption: {} } } } }) },
  ]);
  const result = await createRunner({ COMPOSIO_API_KEY: "test-composio-key", ...COMPOSIO }, { fetchImpl })("check_publishing", {}, AS_TOOL);
  assert.equal(fetchImpl.calls[0].url, "https://backend.composio.dev/api/v3.1/connected_accounts?toolkit_slugs=youtube&user_ids=default&statuses=ACTIVE&limit=20");
  assert.deepEqual(result.data.platforms.map((entry) => [entry.platform, entry.ready, entry.accounts]), [["youtube", true, ["ca_yt"]], ["tiktok", false, []], ["instagram", false, []]]);
  assert.match(result.data.problem, /tiktok: no active tiktok account.*TIKTOK_UPLOAD_VIDEO no longer takes publish, privacy_level/);
  assert.match(result.data.problem, /instagram: .*SHORT_VIDEO_INSTAGRAM_USER_ID is not set/);
  assert.equal(fetchImpl.calls.every((call) => call.method === "GET"), true);
});

test("post text: YouTube gets #Shorts once and a title cut to 100 characters", () => {
  const long = buildPostText("youtube", { title: "x".repeat(120), caption: "c", hashtags: ["#shorts"] });
  assert.equal([...long.title].length, 100);
  assert.equal(long.text, "c\n\n#shorts");
  assert.equal(buildPostText("tiktok", { title: "t", caption: "", hashtags: ["#a"] }).text, "#a");
});
