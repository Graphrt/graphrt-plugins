/**
 * The two plugins together, the way a workflow chains them: three-render draws a transparent 3D clip into the shared
 * output folder, short-video lays it over its background (under the captions) at a scene of the script. Real
 * renderer, real ffmpeg, OpenAI faked. Skipped unless both plugins' real-render requirements are met.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOperationRunner } from "../lib/shared/operations.mjs";
import { createPluginDefinition } from "../definition.mjs";
import { AS_NODE, SAMPLE_SCRIPT, SKIP_WITHOUT_FFMPEG, createRoutingFetch, createRunner, openAiRoutes } from "../../short-video/test/helpers.mjs";
import { SKIP_WITHOUT_RENDERER } from "./helpers.mjs";

const skip = SKIP_WITHOUT_RENDERER || SKIP_WITHOUT_FFMPEG;
const FFMPEG = process.env.SHORT_VIDEO_TEST_FFMPEG || "ffmpeg";

function frameAt(videoPath, seconds) {
  const result = spawnSync(FFMPEG, ["-v", "error", "-ss", String(seconds), "-i", videoPath, "-frames:v", "1", "-vf", "scale=270:480", "-f", "rawvideo", "-pix_fmt", "gray", "-"], { maxBuffer: 16 * 1024 * 1024 });
  assert.ok(result.stdout?.length > 0, String(result.stderr));
  return result.stdout;
}

function changedPixels(first, second) {
  let changed = 0;
  for (let index = 0; index < first.length; index += 1) if (Math.abs(first[index] - second[index]) > 48) changed += 1;
  return changed;
}

test("a three-render clip becomes a layer of a short-video: over the background from scene 2, gone after it ends", { skip, timeout: 240000 }, async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "graphrt-three-overlay-")));
  try {
    const output = join(folder, "out");
    await mkdir(output);
    const threeRender = createOperationRunner(createPluginDefinition(), { THREE_RENDER_OUTPUT_DIR: output });
    const shortVideo = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output }, { fetchImpl: createRoutingFetch(openAiRoutes({ voiceSeconds: 16 })) });

    const clip = await threeRender("render_scene", {
      scene: { template: "text-3d", params: { text: "BAWANG" }, duration: 3, fps: 30, width: 1080, height: 1920, background: "transparent" },
      format: "webm", output_name: "bawang-title",
    }, AS_NODE);
    assert.equal(clip.data.has_alpha, true);

    const plain = await shortVideo("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_NODE);
    const layered = await shortVideo("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, overlays: [{ clip: clip.data.file_name, at: "scene-2" }] }, AS_NODE);
    assert.equal(layered.data.duration_seconds, plain.data.duration_seconds);
    const [overlay] = layered.data.overlays;
    assert.equal(overlay.at, "scene-2");
    assert.ok(overlay.start_seconds > 2, `scene 2 starts at ${overlay.start_seconds} s`);

    const during = overlay.start_seconds + 1.8; // the title has scaled in by then
    const after = overlay.start_seconds + 3 + 1;
    assert.ok(changedPixels(frameAt(plain.data.path, during), frameAt(layered.data.path, during)) > 2000, "the 3D title is drawn over the background");
    assert.ok(changedPixels(frameAt(plain.data.path, 0.5), frameAt(layered.data.path, 0.5)) < 300, "nothing before it starts");
    assert.ok(changedPixels(frameAt(plain.data.path, after), frameAt(layered.data.path, after)) < 300, "and nothing after the clip ends");
    assert.equal((await readdir(output)).filter((name) => name.endsWith(".webm")).length, 1);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a niche file picks the 3D layer: the same render_video call, no per-video code", { skip, timeout: 240000 }, async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "graphrt-three-overlay-")));
  try {
    const output = join(folder, "out");
    const niches = join(folder, "niches");
    await mkdir(output);
    await mkdir(niches);
    const threeRender = createOperationRunner(createPluginDefinition(), { THREE_RENDER_OUTPUT_DIR: output });
    // A fixed brand sting, rendered once and kept: the niche names it by file.
    const sting = await threeRender("render_scene", { scene: { template: "logo-reveal", params: { text: "KOPI" }, duration: 3, background: "transparent" }, format: "mov", output_name: "kopi-sting" }, AS_NODE);
    await writeFile(join(niches, "kopi.json"), JSON.stringify({ id: "kopi", name: "Kopi", topic: "Kopi Nusantara", overlays: [{ clip: sting.data.file_name, at: "hook", position: "center", scale: 0.7 }] }));
    const shortVideo = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output, SHORT_VIDEO_NICHES_DIR: niches }, { fetchImpl: createRoutingFetch(openAiRoutes({ voiceSeconds: 16 })) });
    const video = await shortVideo("render_video", { niche: "kopi", script: SAMPLE_SCRIPT }, AS_NODE);
    assert.deepEqual(video.data.overlays.map(({ clip, position, start_seconds: start }) => [clip, position, start]), [[sting.data.file_name, "center", 0]]);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
