/**
 * The two plugins together, the way a workflow chains them: three-render draws a transparent 3D clip into the shared
 * output folder, short-video lays it over its background (under the captions) at a scene of the script. Real
 * renderer, real ffmpeg, OpenAI faked. Skipped unless both plugins' real-render requirements are met.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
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

test("the example niche plans, renders and lays its 3D layers for real, free (preview), the way the example workflow does", { skip, timeout: 300000 }, async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "graphrt-three-niche-")));
  try {
    const output = join(folder, "out");
    await mkdir(output);
    const examples = new URL("../examples/niche-3d/", import.meta.url);
    const threeRender = createOperationRunner(createPluginDefinition(), { THREE_RENDER_OUTPUT_DIR: output });
    const fetchImpl = createRoutingFetch([]);
    const shortVideo = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output, SHORT_VIDEO_NICHES_DIR: examples.pathname }, { fetchImpl });
    const script = JSON.parse(await readFile(new URL("script.json", examples), "utf8"));

    const plan = (await shortVideo("plan_overlays", { niche: "kopi-3d", script }, AS_NODE)).data;
    assert.equal(plan.clips.length, 2);
    assert.equal(plan.clips[0].scene.params.text, "Kafein", "the title is the script's first scene headline");
    assert.equal(plan.clips[0].scene.colors.primary, "#F5C26B", "the colour is the niche's accent");
    const drawn = [];
    for (const clip of plan.clips) {
      const rendered = await threeRender("render_scene", { scene: clip.scene, format: clip.format, output_name: clip.output_name }, AS_NODE);
      assert.equal(rendered.data.has_alpha, true);
      drawn.push(rendered.data);
    }
    const video = (await shortVideo("render_video", { niche: "kopi-3d", script, drawn, preview: true }, AS_NODE)).data;
    assert.equal(fetchImpl.calls.length, 0, "nothing was sent to OpenAI");
    assert.deepEqual(video.overlays.map(({ at, position }) => [at, position]), [["scene-1", "full"], ["cta", "center"]]);
    assert.ok(video.overlays[1].start_seconds > video.overlays[0].start_seconds);
    assert.equal(video.duration_seconds, 15);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});

test("a three-render PNG sequence is a short-video overlay: drawn per scene, laid with `drawn`, no file conversion", { skip, timeout: 300000 }, async () => {
  const folder = await realpath(await mkdtemp(join(tmpdir(), "graphrt-three-seq-")));
  try {
    const output = join(folder, "out");
    const niches = join(folder, "niches");
    await mkdir(output);
    await mkdir(niches);
    await writeFile(join(niches, "kopi.json"), JSON.stringify({ id: "kopi", name: "Kopi", topic: "Kopi", overlays: [{ scene: { template: "text-3d", params: { text: "{scene.1.headline}" }, duration: 3 }, format: "png_sequence", at: "scene-1" }] }));
    const threeRender = createOperationRunner(createPluginDefinition(), { THREE_RENDER_OUTPUT_DIR: output });
    const shortVideo = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output, SHORT_VIDEO_NICHES_DIR: niches }, { fetchImpl: createRoutingFetch([]) });
    const plan = (await shortVideo("plan_overlays", { niche: "kopi", script: SAMPLE_SCRIPT }, AS_NODE)).data;
    assert.equal(plan.clips[0].format, "png_sequence");
    const drawn = await threeRender("render_scene", { scene: plan.clips[0].scene, format: plan.clips[0].format, output_name: plan.clips[0].output_name }, AS_NODE);
    assert.equal(drawn.data.frames, 90);
    const plain = await shortVideo("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, preview: true }, AS_NODE);
    const video = await shortVideo("render_video", { niche: "kopi", script: SAMPLE_SCRIPT, preview: true, drawn: [drawn.data] }, AS_NODE);
    assert.deepEqual(video.data.overlays.map(({ clip, at }) => [clip, at]), [[drawn.data.file_name, "scene-1"]]);
    const during = video.data.overlays[0].start_seconds + 1.8;
    assert.ok(changedPixels(frameAt(plain.data.path, during), frameAt(video.data.path, during)) > 2000, "the 3D title from the sequence is drawn");
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
});
