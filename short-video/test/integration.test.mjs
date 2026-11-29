/**
 * A real render with the system ffmpeg (OpenAI faked): the video is H.264 + AAC, 1080x1920, 30 fps and as long as
 * planned, and the cover is a JPEG. Skipped when ffmpeg with libass and the gradients source is not installed;
 * SHORT_VIDEO_TEST_FFMPEG names another ffmpeg.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { AS_NODE, FFMPEG, SAMPLE_SCRIPT, SKIP_WITHOUT_FFMPEG, createRoutingFetch, createRunner, openAiRoutes, withFolder } from "./helpers.mjs";

test("render_video makes a real 1080x1920 H.264/AAC video and a JPEG cover", { skip: SKIP_WITHOUT_FFMPEG, timeout: 180000 }, async () => {
  await withFolder(async (folder) => {
    const environment = { SHORT_VIDEO_OUTPUT_DIR: folder, ...(FFMPEG.includes("/") ? { SHORT_VIDEO_FFMPEG_BINARY: FFMPEG } : {}) };
    const result = await createRunner(environment, { fetchImpl: createRoutingFetch(openAiRoutes({ voiceSeconds: 16 })) })("render_video", { niche: "space-facts", script: SAMPLE_SCRIPT }, AS_NODE);
    assert.equal(result.data.duration_seconds, 17.2);
    // ffmpeg prints the stream details of an input it reads on stderr; no ffprobe needed.
    const described = spawnSync(FFMPEG, ["-hide_banner", "-i", result.data.path], { encoding: "utf8" }).stderr;
    assert.match(described, /Video: h264 \(High\).*yuv420p.*1080x1920.*30 fps/);
    assert.match(described, /Audio: aac.*48000 Hz, stereo/);
    const [, hours, minutes, seconds] = /Duration: (\d+):(\d+):([\d.]+)/.exec(described);
    assert.ok(Math.abs(Number(hours) * 3600 + Number(minutes) * 60 + Number(seconds) - 17.2) < 0.15);
    const cover = await readFile(result.data.cover.path);
    assert.deepEqual([...cover.subarray(0, 3)], [0xff, 0xd8, 0xff]);
  });
});
