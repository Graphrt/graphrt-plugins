/**
 * publish_video and check_publishing with the direct publisher (the default): the platforms' own APIs with the
 * tokens social-publisher's connect command saved. The API details are tested in social-publisher; here the
 * wiring: the dry-run plan, a live private post, a failing connection that does not stop the others, and check.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createTokenStore } from "../lib/social-token-store.mjs";
import { describeOutcome } from "../operations/publish.mjs";
import { AS_NODE, AS_TOOL, createRoutingFetch, createRunner, withFolder } from "./helpers.mjs";

const VIDEO_BYTES = Buffer.from("pretend this is an mp4");
const HOUR_LATER = new Date(Date.now() + 3600000).toISOString();
const SESSION = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=s1";
const instantSleep = async () => {};

async function withVideoAndTokens(work) {
  return withFolder(async (folder) => {
    const video = join(folder, "fakta-unik-20261129-000000-abcdef12.mp4");
    await writeFile(video, VIDEO_BYTES);
    const tokenDirectory = join(folder, "tokens");
    const clientFile = join(folder, "google-client.json");
    await writeFile(clientFile, JSON.stringify({ installed: { client_id: "test-client", client_secret: "test-google-secret" } }));
    const store = createTokenStore({ directory: tokenDirectory });
    const environment = { SHORT_VIDEO_OUTPUT_DIR: folder, SOCIAL_PUBLISHER_TOKEN_DIR: tokenDirectory, SOCIAL_PUBLISHER_GOOGLE_CLIENT_FILE: clientFile };
    return work({ folder, video, store, environment });
  });
}

const publishArguments = (video, extra = {}) => ({ niche: "fakta-unik", video, video_title: "Kenapa Bawang Bikin Mata Perih?", caption: "Penjelasan singkat.", hashtags: ["#bawang", "sains"], ...extra });

test("the dry run (the default) shows the platform API requests and sends nothing", async () => {
  await withVideoAndTokens(async ({ video, environment }) => {
    const fetchImpl = createRoutingFetch([]);
    const result = await createRunner(environment, { fetchImpl })("publish_video", publishArguments(video), AS_NODE);
    assert.equal(fetchImpl.calls.length, 0);
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status]), [["youtube", "dry_run"], ["tiktok", "dry_run"], ["instagram", "skipped"]]);
    const [youtube, tiktok] = result.data.results;
    assert.deepEqual(youtube.would_send[0], {
      method: "POST", url: "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status",
      body: {
        snippet: { title: "Kenapa Bawang Bikin Mata Perih?", description: "Penjelasan singkat.\n\n#bawang #sains #Shorts", tags: ["bawang", "sains"], categoryId: "27" },
        status: { privacyStatus: "private", selfDeclaredMadeForKids: false, containsSyntheticMedia: true },
      },
    });
    assert.equal(tiktok.would_send[0].url, "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/");
  });
});

test("live private post: YouTube goes up privately; TikTok, never connected, fails alone and says how to connect", async () => {
  await withVideoAndTokens(async ({ video, store, environment }) => {
    await store.write("youtube", { client_id: "test-client", access_token: "yt-access", access_token_expires_at: HOUR_LATER, refresh_token: "yt-refresh", scope: "youtube.upload" });
    const fetchImpl = createRoutingFetch([
      { match: (url) => url.startsWith("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part="), reply: () => ({ status: 200, json: {}, headers: { location: SESSION } }) },
      { match: (url) => url === SESSION, reply: () => ({ status: 200, json: { id: "vid1" } }) },
    ]);
    const result = await createRunner({ ...environment, SHORT_VIDEO_PUBLISH_DRY_RUN: "0" }, { fetchImpl, sleep: instantSleep })("publish_video", publishArguments(video, { platforms: ["youtube", "tiktok"] }), AS_NODE);
    assert.equal(result.data.publisher, "direct");
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status, entry.id]), [["youtube", "uploaded", "vid1"], ["tiktok", "failed", null]]);
    assert.match(result.data.results[1].note, /TikTok is not connected: run the social-publisher connect command for tiktok/);
    assert.equal(fetchImpl.calls[0].headers.authorization, "Bearer yt-access");
    assert.equal(result.data.summary.split("\n")[0], "YouTube: diunggah sebagai video privat (YouTube Studio) https://youtube.com/shorts/vid1");
  });
});

test("an expired connection on one platform does not stop the others (unlike a refused Composio key)", async () => {
  await withVideoAndTokens(async ({ video, store, environment }) => {
    await store.write("youtube", { client_id: "test-client", access_token: "yt-access", access_token_expires_at: new Date(Date.now() - 3600000).toISOString(), refresh_token: "yt-refresh" });
    const fetchImpl = createRoutingFetch([{ match: (url) => url === "https://oauth2.googleapis.com/token", reply: () => ({ status: 400, json: { error: "invalid_grant", error_description: "Token has been expired or revoked." } }) }]);
    const result = await createRunner({ ...environment, SHORT_VIDEO_PUBLISH_DRY_RUN: "0" }, { fetchImpl, sleep: instantSleep })("publish_video", publishArguments(video, { platforms: ["youtube", "instagram"] }), AS_NODE);
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status, entry.error_kind]), [["youtube", "failed", "auth_error"], ["instagram", "skipped", undefined]]);
    assert.match(result.data.results[0].note, /connect command for youtube again/);
  });
});

test("a TikTok SELF_ONLY post is described as only-me, not as a draft", () => {
  const result = { platform: "tiktok", status: "uploaded", privacy_level: "SELF_ONLY", url: null, note: "" };
  assert.match(describeOutcome(result, "en"), /only me/);
  assert.match(describeOutcome({ ...result, privacy_level: null }, "id"), /draf ke kotak masuk/);
});

test("check_publishing with the direct publisher reports every platform's connection", async () => {
  await withVideoAndTokens(async ({ environment }) => {
    const result = await createRunner(environment, { fetchImpl: createRoutingFetch([]) })("check_publishing", {}, AS_TOOL);
    assert.deepEqual([result.data.ready, result.data.publisher, result.data.dry_run], [false, "direct", true]);
    assert.deepEqual(result.data.platforms.map((entry) => [entry.platform, entry.connected]), [["youtube", false], ["tiktok", false], ["instagram", false]]);
    assert.match(result.data.problem, /youtube: not connected/);
  });
});

test("SHORT_VIDEO_PUBLISHER accepts only direct or composio", async () => {
  await assert.rejects(createRunner({ SHORT_VIDEO_PUBLISHER: "buffer" }, { fetchImpl: createRoutingFetch([]) })("check_publishing", {}, AS_TOOL), /SHORT_VIDEO_PUBLISHER must be one of direct, composio/);
});
