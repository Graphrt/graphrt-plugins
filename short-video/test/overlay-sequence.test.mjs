/** PNG sequences as overlays: the checks on the folder, the ffmpeg input, and a real render over a sequence. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { link, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readSequence } from "../lib/overlay-sequence.mjs";
import { buildRenderArguments } from "../lib/render.mjs";
import { AS_NODE, FFMPEG, SAMPLE_SCRIPT, SKIP_WITHOUT_FFMPEG, createFakeFfmpeg, createRoutingFetch, createRunner, withFolder } from "./helpers.mjs";

const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]);
const sequenceJson = (extra = {}) => JSON.stringify({ pattern: "frame-%06d.png", start_number: 1, frames: 3, fps: 10, width: 270, height: 480, alpha: true, ...extra });

async function makeFolder(output, name = "clip-1", { frames = 3, json = sequenceJson() } = {}) {
  const folder = join(output, name);
  await mkdir(folder);
  for (let frame = 1; frame <= frames; frame += 1) await writeFile(join(folder, `frame-${String(frame).padStart(6, "0")}.png`), PNG_HEAD);
  await writeFile(join(folder, "sequence.json"), json);
  return folder;
}

test("a good sequence folder is read through its sequence.json", async () => {
  await withFolder(async (output) => {
    const folder = await makeFolder(output);
    assert.deepEqual(await readSequence(join(folder, "sequence.json")), { directory: folder, pattern: "frame-%06d.png", path: join(folder, "frame-%06d.png"), fps: 10, frames: 3, width: 270, height: 480 });
  });
});

test("a sequence that is not what three-render writes is refused, with the frame named", async () => {
  await withFolder(async (output) => {
    const attempt = async (name, options, expected, prepare) => {
      const folder = await makeFolder(output, name, options);
      await prepare?.(folder);
      await assert.rejects(readSequence(join(folder, "sequence.json")), expected, name);
    };
    await attempt("missing", { frames: 2 }, { kind: "not_found", message: /missing frame 3 of 3/ });
    await attempt("bad-json", { json: "{nope" }, { kind: "invalid_input", message: /not valid JSON/ });
    await attempt("bad-pattern", { json: sequenceJson({ pattern: "../x-%d.png" }) }, { kind: "invalid_input", message: /must be the one three-render writes/ });
    await attempt("too-many", { json: sequenceJson({ frames: 5000 }) }, { kind: "invalid_input", message: /frames up to 1800/ });
    await attempt("bad-fps", { json: sequenceJson({ fps: 120 }) }, { kind: "invalid_input", message: /fps up to 60/ });
    await attempt("not-png", {}, { kind: "invalid_input", message: /Frame 2 of the sequence is not a PNG/ }, (folder) => writeFile(join(folder, "frame-000002.png"), "text file"));
    await attempt("linked", {}, { kind: "invalid_input", message: /Frame 1 .* plain file/ }, async (folder) => {
      await writeFile(join(output, "outside.png"), PNG_HEAD);
      await import("node:fs/promises").then(({ rm }) => rm(join(folder, "frame-000001.png")));
      await symlink(join(output, "outside.png"), join(folder, "frame-000001.png"));
    });
    await attempt("hardlinked", {}, { kind: "invalid_input", message: /Frame 3 .* plain file/ }, async (folder) => link(join(folder, "frame-000003.png"), join(output, "another-name.png")));
    await attempt("100%-sure", {}, { kind: "invalid_input", message: /must not contain a % character/ });
  });
});

test("a sequence overlay reads its frames by pattern at their own frame rate", () => {
  const args = buildRenderArguments({
    visual: { palette: ["#0B1026", "#3B1C71"], background: "linear" }, seconds: 18, seed: 7, voicePath: "/tmp/v.wav", assPath: "/tmp/m.ass", outputPath: "/out/x.mp4", platform: "linux",
    overlays: [{ path: "/o/c/sequence.json", sequence: { path: "/o/c/frame-%06d.png", fps: 24 }, start: 2, position: "full", scale: 1 }],
  });
  const start = args.indexOf("file:/o/c/frame-%06d.png");
  assert.deepEqual(args.slice(start - 11, start + 1), ["-protocol_whitelist", "file", "-format_whitelist", "image2", "-f", "image2", "-framerate", "24", "-start_number", "1", "-i", "file:/o/c/frame-%06d.png"]);
  assert.match(args[args.indexOf("-filter_complex") + 1], /\[2:v\]format=rgba,scale=1080:1920,setpts=PTS-STARTPTS\+2\.000\/TB/);
});

test("render_video accepts a sequence folder's sequence.json as a clip and reports the folder; other .json files are refused", async () => {
  await withFolder(async (output) => {
    const folder = await makeFolder(output);
    await writeFile(join(output, "notes.json"), "{}");
    const runProcess = createFakeFfmpeg();
    const run = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output }, { fetchImpl: createRoutingFetch([]), runProcess });
    const result = await run("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, preview: true, overlays: [{ clip: "clip-1/sequence.json", at: "scene-1" }] }, AS_NODE);
    assert.equal(result.data.overlays[0].clip, "clip-1");
    assert.ok(runProcess.runs[0].args.includes(`file:${join(folder, "frame-%06d.png")}`));
    await assert.rejects(run("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, preview: true, overlays: [{ clip: "notes.json" }] }, AS_NODE), { kind: "invalid_input", message: /only a \.mov, a \.webm or a PNG sequence's sequence\.json/ });
    assert.equal(runProcess.runs.length, 2, "only the first call rendered (the video and its cover)");
  });
});

test("render_video turns a drawn png_sequence result into its sequence.json", async () => {
  await withFolder(async (output) => {
    await makeFolder(output, "drawn-1");
    const niches = join(output, "..", `niches-${Date.now()}`);
    await mkdir(niches);
    await writeFile(join(niches, "kopi.json"), JSON.stringify({ id: "kopi", name: "Kopi", topic: "Kopi", overlays: [{ scene: { template: "text-3d" }, format: "png_sequence", at: "hook" }] }));
    const run = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output, SHORT_VIDEO_NICHES_DIR: niches }, { fetchImpl: createRoutingFetch([]), runProcess: createFakeFfmpeg() });
    const result = await run("render_video", { niche: "kopi", script: SAMPLE_SCRIPT, preview: true, drawn: [{ file_name: "drawn-1", frame_pattern: "frame-%06d.png" }] }, AS_NODE);
    assert.equal(result.data.overlays[0].clip, "drawn-1");
  });
});

test("a real render lays a PNG sequence over the background", { skip: SKIP_WITHOUT_FFMPEG, timeout: 180000 }, async () => {
  await withFolder(async (output) => {
    const folder = join(output, "red-1");
    await mkdir(folder);
    // Ten frames of a red, half-transparent-free square in the middle of a transparent 1080x1920 frame, drawn by ffmpeg itself.
    const made = spawnSync(FFMPEG, ["-v", "error", "-f", "lavfi", "-i", "color=c=0x00000000:s=1080x1920:r=10:d=1,format=rgba,drawbox=x=240:y=660:w=600:h=600:color=red@1:t=fill:replace=1", "-frames:v", "10", join(folder, "frame-%06d.png")]);
    assert.equal(made.status, 0, String(made.stderr));
    await writeFile(join(folder, "sequence.json"), sequenceJson({ frames: 10, width: 1080, height: 1920 }));
    const run = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output }, { fetchImpl: createRoutingFetch([]) });
    const redPixels = (path, atSeconds) => {
      const frame = spawnSync(FFMPEG, ["-v", "error", "-ss", String(atSeconds), "-i", path, "-frames:v", "1", "-vf", "scale=270:480", "-f", "rawvideo", "-pix_fmt", "rgb24", "-"], { maxBuffer: 16 * 1024 * 1024 }).stdout;
      let red = 0;
      for (let index = 0; index < frame.length; index += 3) if (frame[index] > 200 && frame[index + 1] < 60 && frame[index + 2] < 60) red += 1;
      return red;
    };
    const plain = await run("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, preview: true }, AS_NODE);
    const layered = await run("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, preview: true, overlays: [{ clip: "red-1/sequence.json", at: 2 }] }, AS_NODE);
    assert.ok(redPixels(layered.data.path, 2.5) > 5000, "the square is drawn while the sequence plays");
    assert.ok(redPixels(plain.data.path, 2.5) < 200);
    assert.ok(redPixels(layered.data.path, 5) < 200, "and gone after its one second");
  });
});

test("a sequence whose frames together exceed the input size cap is refused", async () => {
  await withFolder(async (output) => {
    const folder = await makeFolder(output, "heavy");
    await assert.rejects(readSequence(join(folder, "sequence.json"), { maxTotalBytes: PNG_HEAD.length * 3 - 1 }), { kind: "invalid_input", message: /add up to more than/ });
    assert.equal((await readSequence(join(folder, "sequence.json"), { maxTotalBytes: PNG_HEAD.length * 3 })).frames, 3);
  });
});
