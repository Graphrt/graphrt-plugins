/**
 * Real renders: the real worker, three.js, headless-gl on software OpenGL in a private Xvfb, and ffmpeg. Skipped where
 * those are missing (CI without Xvfb or the native addon); see SKIP_WITHOUT_RENDERER.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AS_TOOL, SKIP_WITHOUT_RENDERER, withRunner } from "./helpers.mjs";

const options = { skip: SKIP_WITHOUT_RENDERER, timeout: 180000 };
const SMALL = { duration: 1, fps: 10, width: 270, height: 480 };

function probe(filePath) {
  const result = spawnSync("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=width,height,nb_read_frames,codec_name,pix_fmt", "-of", "json", filePath], { encoding: "utf8" });
  return JSON.parse(result.stdout).streams[0];
}

/** Decodes one frame to raw RGBA (decoder forced for webm, whose alpha only libvpx reads). Templates scale in from nothing, so ask for a frame after the start. */
function readRgbaFrame(filePath, { decoder, atSeconds = 0 } = {}) {
  const result = spawnSync("ffmpeg", ["-v", "error", ...(decoder ? ["-c:v", decoder] : []), "-ss", String(atSeconds), "-i", filePath, "-frames:v", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "-"], { maxBuffer: 64 * 1024 * 1024 });
  return result.stdout;
}

const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

test("real render: every shipped template makes a playable mp4 of the right size and frame count", options, () =>
  withRunner({}, async ({ runOperation }) => {
    for (const template of ["text-3d", "product-spin", "logo-reveal"]) {
      const { data } = await runOperation("render_scene", { scene: { template, ...SMALL } }, AS_TOOL);
      const stream = probe(data.path);
      assert.deepEqual([stream.codec_name, stream.pix_fmt, stream.width, stream.height, stream.nb_read_frames], ["h264", "yuv420p", 270, 480, "10"], template);
      assert.match(data.render.gl_version, /WebGL 1\.0/);
    }
  }));

test("real render: the same scene twice gives identical frames, and frames differ over time", options, () =>
  withRunner({}, async ({ runOperation }) => {
    const scene = { template: "text-3d", params: { text: "Same" }, ...SMALL };
    const first = await runOperation("render_preview", { scene, time: 0.7 }, AS_TOOL);
    const second = await runOperation("render_preview", { scene, time: 0.7 }, AS_TOOL);
    const later = await runOperation("render_preview", { scene, time: 0 }, AS_TOOL);
    const [firstBytes, secondBytes, laterBytes] = await Promise.all([first, second, later].map(({ data }) => readFile(data.path)));
    assert.equal(sha(readRgbaFrame(first.data.path)), sha(readRgbaFrame(second.data.path)));
    assert.notEqual(sha(firstBytes), sha(laterBytes));
    assert.ok(firstBytes.length > 1000 && secondBytes.length > 1000);
  }));

test("real render: a transparent background keeps its alpha in mov, webm and png, with the 3D object opaque inside", options, () =>
  withRunner({}, async ({ runOperation }) => {
    const scene = { template: "product-spin", ...SMALL, duration: 0.5, background: "transparent" };
    const checks = [
      [(await runOperation("render_scene", { scene, format: "mov" }, AS_TOOL)).data.path, undefined, /^yuva444p/, 0.3],
      [(await runOperation("render_scene", { scene, format: "webm" }, AS_TOOL)).data.path, "libvpx-vp9", null, 0.3],
      [(await runOperation("render_preview", { scene, time: 0.4 }, AS_TOOL)).data.path, undefined, null, 0],
    ];
    for (const [path, decoder, pixelFormat, atSeconds] of checks) {
      const rgba = readRgbaFrame(path, { decoder, atSeconds });
      let transparent = 0;
      let opaque = 0;
      for (let index = 3; index < rgba.length; index += 4) {
        if (rgba[index] === 0) transparent += 1;
        else if (rgba[index] > 250) opaque += 1;
      }
      const pixels = rgba.length / 4;
      assert.ok(transparent > pixels * 0.3, `${path}: the empty background is transparent (${transparent}/${pixels})`);
      assert.ok(opaque > pixels * 0.03, `${path}: the object is opaque (${opaque}/${pixels})`);
      if (pixelFormat) assert.match(probe(path).pix_fmt, pixelFormat);
    }
  }));

test("real render: a transparent clip overlays a 9:16 background video, the way short-video would use it", options, () =>
  withRunner({}, async ({ runOperation, outputDirectory }) => {
    const overlay = (await runOperation("render_scene", { scene: { template: "text-3d", params: { text: "OVER" }, duration: 0.5, fps: 10, width: 270, height: 480, background: "transparent" }, format: "mov" }, AS_TOOL)).data.path;
    const composed = join(outputDirectory, "composed.mp4");
    const result = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x2060a0:s=270x480:r=10:d=0.5", "-i", overlay, "-filter_complex", "[0][1]overlay=format=auto", "-pix_fmt", "yuv420p", composed]);
    assert.equal(result.status, 0, String(result.stderr));
    const rgba = readRgbaFrame(composed, { atSeconds: 0.3 });
    const corner = [rgba[0], rgba[1], rgba[2]];
    assert.ok(corner[2] > corner[0] + 40, "the background video shows through where the overlay is transparent");
    let reddish = 0;
    for (let index = 0; index < rgba.length; index += 4) if (rgba[index] > 150 && rgba[index + 2] < 120) reddish += 1;
    assert.ok(reddish > 100, "the 3D text is drawn over it");
  }));

test("real render: a picture from the input folder becomes the product", options, () =>
  withRunner({}, async ({ runOperation, inputDirectory }) => {
    const picture = join(inputDirectory, "product.png");
    const made = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x00ff00:s=200x100,format=rgba", "-frames:v", "1", picture]);
    assert.equal(made.status, 0);
    const scene = { template: "product-spin", params: { image: "product.png", turns_per_second: 0 }, ...SMALL, duration: 0.5 };
    const { data } = await runOperation("render_preview", { scene, time: 0.4 }, AS_TOOL);
    const rgba = readRgbaFrame(data.path);
    let green = 0;
    for (let index = 0; index < rgba.length; index += 4) if (rgba[index + 1] > 120 && rgba[index] < 90 && rgba[index + 2] < 90) green += 1;
    assert.ok(green > 500, `the green picture is on the 3D card (${green} green pixels)`);
    await writeFile(join(inputDirectory, "broken.png"), "not an image");
    await assert.rejects(runOperation("render_preview", { scene: { ...scene, params: { image: "broken.png" } } }, AS_TOOL), { kind: "plugin_error", message: /The render failed/ });
    assert.deepEqual((await readdir(inputDirectory)).sort(), ["broken.png", "product.png"]);
  }));

test("real render: supersampling and odd-but-legal sizes work, and cancel stops the render", options, () =>
  withRunner({}, async ({ runOperation }) => {
    const smooth = await runOperation("render_scene", { scene: { template: "logo-reveal", ...SMALL, duration: 0.3 }, supersample: 2 }, AS_TOOL);
    assert.equal(probe(smooth.data.path).width, 270);
    const odd = await runOperation("render_preview", { scene: { template: "text-3d", ...SMALL, width: 271, height: 479 } }, AS_TOOL);
    assert.ok(odd.data.size_bytes > 100);
    const controller = new AbortController();
    const running = runOperation("render_scene", { scene: { template: "text-3d", duration: 30, fps: 60, width: 1080, height: 1920 } }, { ...AS_TOOL, signal: controller.signal });
    setTimeout(() => controller.abort(), 1500);
    await assert.rejects(running, { kind: "cancelled" });
  }));

test("real render: a PNG sequence has one transparent RGBA PNG per frame and overlays with ffmpeg", options, () =>
  withRunner({}, async ({ runOperation, outputDirectory }) => {
    const scene = { template: "text-3d", params: { text: "SEQ" }, ...SMALL, duration: 0.5, background: "transparent" };
    const { data } = await runOperation("render_scene", { scene, format: "png_sequence" }, AS_TOOL);
    assert.equal(data.frames, 5);
    const names = (await readdir(data.path)).sort();
    assert.deepEqual(names.slice(0, 2), ["frame-000001.png", "frame-000002.png"]);
    const last = join(data.path, "frame-000005.png");
    const stream = probe(last);
    assert.deepEqual([stream.codec_name, stream.pix_fmt, stream.width, stream.height], ["png", "rgba", 270, 480]);
    const rgba = readRgbaFrame(last);
    let transparent = 0;
    let opaque = 0;
    for (let index = 3; index < rgba.length; index += 4) {
      if (rgba[index] === 0) transparent += 1;
      else if (rgba[index] > 250) opaque += 1;
    }
    assert.ok(transparent > rgba.length / 4 * 0.3 && opaque > rgba.length / 4 * 0.02, `alpha is kept (${transparent} clear, ${opaque} solid)`);
    const composed = join(outputDirectory, "composed.mp4");
    const result = spawnSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=0x2060a0:s=270x480:r=10:d=0.5", "-framerate", "10", "-i", join(data.path, "frame-%06d.png"), "-filter_complex", "[0][1]overlay=format=auto", "-pix_fmt", "yuv420p", composed]);
    assert.equal(result.status, 0, String(result.stderr));
  }));
