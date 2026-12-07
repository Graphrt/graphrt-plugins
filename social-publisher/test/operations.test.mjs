/**
 * The operations over the real definition, with a fake fetch and a temp token folder: dry run by default, the
 * agent policy, the file allowlist, a live private publish to all three platforms, and check_publishing.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";
import { DIRECT_PUBLISHING_VARIABLES } from "../lib/social-publisher.mjs";
import { ALL_VARIABLES } from "../lib/settings.mjs";
import { createFakeFetch, createInstantSleep, NOW, saveConnections, withSocialFolder } from "./social-test-helpers.mjs";

const AS_NODE = { source: "node" };
const AS_TOOL = { source: "tool" };

function runner(environment, fetchImpl) {
  return createOperationRunner(createPluginDefinition({ fetchImpl, sleep: createInstantSleep(), now: () => NOW }), environment);
}

const publishArguments = (video, extra = {}) => ({ video, video_title: "Why onions sting", caption: "Short answer.", hashtags: ["#onion", "science"], ...extra });

test("the dry run (the default) sends nothing, reads no token, and shows the requests per platform", async () => {
  await withSocialFolder(async ({ environment, folder, videoPath }) => {
    const fetchImpl = createFakeFetch([]);
    const result = await runner({ ...environment, SOCIAL_PUBLISHER_INPUT_DIRS: folder }, fetchImpl)("publish_video", publishArguments(videoPath), AS_NODE);
    assert.equal(fetchImpl.calls.length, 0);
    assert.deepEqual([result.data.dry_run, result.data.publisher], [true, "dry_run"]);
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status]), [["youtube", "dry_run"], ["tiktok", "dry_run"], ["instagram", "skipped"]]);
    const [youtube, tiktok] = result.data.results;
    assert.deepEqual(youtube.would_send[0].body.snippet, { title: "Why onions sting", description: "Short answer.\n\n#onion #science #Shorts", tags: ["onion", "science"], categoryId: "22" });
    assert.equal(youtube.would_send[0].body.status.containsSyntheticMedia, false);
    assert.equal(tiktok.would_send[0].url, "https://open.tiktokapis.com/v2/post/publish/inbox/video/init/");
    assert.match(tiktok.note, /Private here means: sent to your TikTok inbox/);
  });
});

test("agents need the opt-in, can never post publicly, and only send .mp4 files from the allowed folders", async () => {
  await withSocialFolder(async ({ environment, folder, videoPath }) => {
    const base = { ...environment, SOCIAL_PUBLISHER_INPUT_DIRS: folder };
    await assert.rejects(runner(base, createFakeFetch([]))("publish_video", publishArguments(videoPath), AS_TOOL), { kind: "permission_denied" });
    const allowed = runner({ ...base, SOCIAL_PUBLISHER_TOOL_ALLOW_PUBLISH: "1" }, createFakeFetch([]));
    await assert.rejects(allowed("publish_video", publishArguments(videoPath, { visibility: "public" }), AS_TOOL), /only publish privately/);
    assert.equal((await allowed("publish_video", publishArguments(videoPath), AS_TOOL)).data.dry_run, true);
    await writeFile(join(folder, "notes.txt"), "x");
    await assert.rejects(allowed("publish_video", publishArguments(join(folder, "notes.txt")), AS_TOOL), { kind: "invalid_input" });
    await assert.rejects(allowed("publish_video", publishArguments("/etc/hostname"), AS_TOOL), { kind: "not_found" });
    await assert.rejects(allowed("publish_video", publishArguments(videoPath, { hashtags: ["no spaces"] }), AS_TOOL), /not a hashtag/);
    await assert.rejects(allowed("publish_video", publishArguments(videoPath, { video_title: "   " }), AS_TOOL), /must not be blank/);
    await assert.rejects(runner({ ...environment }, createFakeFetch([]))("publish_video", publishArguments(videoPath), AS_NODE), /Set SOCIAL_PUBLISHER_INPUT_DIRS/);
  });
});

test("live private publish: YouTube private, TikTok draft, Instagram skipped; one failure does not stop the rest", async () => {
  await withSocialFolder(async ({ environment, store, folder, videoPath }) => {
    await saveConnections(store);
    const session = "https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&upload_id=s";
    const fetchImpl = createFakeFetch([
      { match: (call) => call.url.startsWith("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part="), reply: () => ({ status: 200, json: {}, headers: { location: session } }) },
      { match: (call) => call.url === session, reply: () => ({ status: 200, json: { id: "vid1" } }) },
      { match: (call) => call.url.endsWith("/inbox/video/init/"), reply: () => ({ status: 403, json: { error: { code: "scope_not_authorized", message: "", log_id: "L1" } } }) },
    ]);
    const result = await runner({ ...environment, SOCIAL_PUBLISHER_INPUT_DIRS: folder, SOCIAL_PUBLISHER_DRY_RUN: "0" }, fetchImpl)("publish_video", publishArguments(videoPath, { ai_generated: true }), AS_NODE);
    assert.deepEqual(result.data.results.map((entry) => [entry.platform, entry.status]), [["youtube", "uploaded"], ["tiktok", "failed"], ["instagram", "skipped"]]);
    assert.equal(result.data.failed, 1);
    assert.equal(result.data.publisher, "direct");
    assert.match(result.data.results[1].note, /lacks a scope/);
    assert.equal(fetchImpl.calls[0].json.status.containsSyntheticMedia, true);
    assert.match(result.data.summary, /^YouTube: uploaded as a private video .* https:\/\/youtube.com\/shorts\/vid1\nTikTok: failed: /);
    // No token ever appears in the result.
    assert.equal(/yt-access-1|tt-access-1|ig-user-token/.test(JSON.stringify(result)), false);
  });
});

test("check_publishing reports each platform; agents may run it; tokens never appear in it", async () => {
  await withSocialFolder(async ({ environment, store }) => {
    await saveConnections(store, { tiktok: false, instagram: false });
    const fetchImpl = createFakeFetch([{ match: (call) => call.url.startsWith("https://www.googleapis.com/youtube/v3/channels"), reply: () => ({ json: { items: [{ id: "UC1", snippet: { title: "My Channel" } }] } }) }]);
    const result = await runner(environment, fetchImpl)("check_publishing", {}, AS_TOOL);
    assert.deepEqual(result.data.platforms.map((entry) => [entry.platform, entry.ready]), [["youtube", true], ["tiktok", false], ["instagram", false]]);
    assert.equal(result.data.ready, false);
    assert.match(result.data.problem, /TikTok: not connected/);
    assert.equal(JSON.stringify(result).includes("yt-access-1"), false);
  });
});

test("the manifest names every variable the plugin reads, and the settings file matches the code's defaults", async () => {
  for (const name of DIRECT_PUBLISHING_VARIABLES) assert.ok(ALL_VARIABLES.includes(name), name);
  const manifest = JSON.parse(await readFile(new URL("../graphrt-plugin.json", import.meta.url), "utf8"));
  assert.deepEqual(manifest.permissions.env, [...ALL_VARIABLES]);
  const { settings } = JSON.parse(await readFile(new URL("../graphrt-settings.json", import.meta.url), "utf8"));
  const byName = Object.fromEntries(settings.map((entry) => [entry.name, entry]));
  assert.deepEqual([byName.SOCIAL_PUBLISHER_DRY_RUN.default, byName.SOCIAL_PUBLISHER_TIKTOK_PRIVATE_MODE.default, byName.SOCIAL_PUBLISHER_META_GRAPH_VERSION.default], ["1", "draft", "v27.0"]);
  assert.equal(manifest.tools.some((tool) => tool.name === "check_publishing"), true);
});
