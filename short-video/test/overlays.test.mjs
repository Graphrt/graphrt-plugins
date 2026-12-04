/** Overlay clips: configuration checks, when they start, the ffmpeg graph, niche files and render_video. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normaliseNiche } from "../lib/niche.mjs";
import { normaliseOverlays, resolveOverlayStart } from "../lib/overlays.mjs";
import { buildRenderArguments } from "../lib/render.mjs";
import { AS_NODE, AS_TOOL, SAMPLE_SCRIPT, createFakeFfmpeg, createRoutingFetch, createRunner, openAiRoutes, withFolder } from "./helpers.mjs";

const visual = { palette: ["#0B1026", "#3B1C71"], background: "linear" };
const base = { visual, seconds: 18, seed: 7, voicePath: "/tmp/v.wav", assPath: "/tmp/m.ass", outputPath: "/out/x.mp4", platform: "linux" };
const graph = (args) => args[args.indexOf("-filter_complex") + 1];

test("overlays get their defaults: from the hook, full frame, scale 0.8", () => {
  assert.deepEqual(normaliseOverlays([{ clip: "intro.webm" }]), [{ clip: "intro.webm", at: "hook", position: "full", scale: 0.8 }]);
  assert.deepEqual(normaliseOverlays([{ clip: " a.mov ", at: "2.5", position: "top", scale: "0.5" }]), [{ clip: "a.mov", at: 2.5, position: "top", scale: 0.5 }]);
  assert.deepEqual(normaliseOverlays(undefined), []);
  assert.deepEqual(normaliseOverlays([]), []);
});

test("bad overlays are refused with the field named", () => {
  const cases = [
    ["nope", /must be a list of at most 4/],
    [Array(5).fill({ clip: "a.mov" }), /at most 4/],
    [["a.mov"], /overlays\[0\] must be an object/],
    [[{}], /needs exactly one of clip/],
    [[{ clip: "a.mov", color: "red" }], /unknown field `color`/],
    [[{ clip: "a.mov", at: "middle" }], /\.at must be seconds/],
    [[{ clip: "a.mov", at: 60 }], /\.at must be seconds/],
    [[{ clip: "a.mov", at: -1 }], /\.at must be seconds/],
    [[{ clip: "a.mov", at: "scene-0" }], /\.at must be seconds/],
    [[{ clip: "a.mov", position: "left" }], /position must be one of/],
    [[{ clip: "a.mov", scale: 1.5 }], /scale must be a number from 0.1 to 1/],
    [[{ clip: "a.mov", scale: "big" }], /scale/],
  ];
  for (const [raw, message] of cases) assert.throws(() => normaliseOverlays(raw), { kind: "invalid_input", message });
});

test("an overlay starts at the hook, a scene, the call to action, the outro or a number of seconds", () => {
  const script = { parts: [{ start: 0, end: 3 }, { start: 3, end: 8 }, { start: 8, end: 12 }, { start: 12, end: 16 }], sceneCount: 2, hasCallToAction: true, totalSeconds: 18 };
  assert.equal(resolveOverlayStart("hook", script), 0);
  assert.equal(resolveOverlayStart("scene-1", script), 3);
  assert.equal(resolveOverlayStart("scene-2", script), 8);
  assert.equal(resolveOverlayStart("cta", script), 12);
  assert.equal(resolveOverlayStart("outro", script), 16.8);
  assert.equal(resolveOverlayStart(4.5, script), 4.5);
  assert.throws(() => resolveOverlayStart("scene-3", script), { kind: "invalid_input", message: /script has 2 scenes/ });
  assert.throws(() => resolveOverlayStart("cta", { ...script, hasCallToAction: false }), { message: /no call to action/ });
  assert.throws(() => resolveOverlayStart(17.9, script), { message: /starts at 17.9 s, but the video is 18.0 s/ });
});

test("without overlays the render graph is the one it always was", () => {
  assert.match(graph(buildRenderArguments(base)), /^\[0:v\]vignette=angle=PI\/5,ass=filename=.*format=yuv420p\[v\];\[1:a\]/);
  assert.deepEqual(buildRenderArguments({ ...base, overlays: [] }), buildRenderArguments(base));
});

test("overlays go over the background, under the captions, each shifted to its start", () => {
  const args = buildRenderArguments({ ...base, overlays: [{ path: "/o/logo.mov", start: 0, position: "full", scale: 1 }, { path: "/o/badge.webm", start: 4.25, position: "bottom", scale: 0.5 }] });
  const filters = graph(args);
  assert.match(filters, /^\[0:v\]vignette=angle=PI\/5\[layer0\];/);
  assert.match(filters, /\[2:v\]format=rgba,scale=1080:1920,setpts=PTS-STARTPTS\+0\.000\/TB\[clip0\];\[layer0\]\[clip0\]overlay=x=0:y=0:eof_action=pass:format=auto\[layer1\]/);
  assert.match(filters, /\[3:v\]format=rgba,scale=540:-2,setpts=PTS-STARTPTS\+4\.250\/TB\[clip1\];\[layer1\]\[clip1\]overlay=x=\(W-w\)\/2:y=H-h-H\*0\.14:eof_action=pass:format=auto\[layer2\];\[layer2\]ass=filename=.*,format=yuv420p\[v\];\[1:a\]/);
  const inputs = args.flatMap((argument, index) => (argument === "-i" ? [args[index + 1]] : []));
  assert.deepEqual(inputs.slice(1), ["file:/tmp/v.wav", "file:/o/logo.mov", "file:/o/badge.webm"]);
  // webm alpha needs the VP9 decoder; mov does not; both keep ffmpeg to plain files and QuickTime/Matroska demuxers.
  const webmStart = args.indexOf("file:/o/badge.webm");
  assert.deepEqual(args.slice(webmStart - 7, webmStart), ["-protocol_whitelist", "file", "-format_whitelist", "mov,mp4,m4a,3gp,3g2,mj2,matroska,webm", "-c:v", "libvpx-vp9", "-i"]);
  assert.equal(args.slice(args.indexOf("file:/o/logo.mov") - 5, args.indexOf("file:/o/logo.mov")).includes("libvpx-vp9"), false);
});

test("with music the overlay inputs come after the music input", () => {
  const args = buildRenderArguments({ ...base, musicPath: "/m/a.mp3", overlays: [{ path: "/o/a.mov", start: 1, position: "top", scale: 0.8 }] });
  assert.match(graph(args), /\[3:v\]format=rgba,scale=864:-2,setpts=PTS-STARTPTS\+1\.000\/TB\[clip0\].*overlay=x=\(W-w\)\/2:y=H\*0\.06/);
  assert.match(graph(args), /\[2:a\]aresample/);
});

test("a niche may list overlays; a bad one is named with the file", () => {
  const niche = normaliseNiche({ id: "kopi", name: "Kopi", topic: "Kopi", overlays: [{ clip: "sting.webm", at: "scene-1", position: "center", scale: 0.6 }] }, "kopi.json");
  assert.deepEqual(niche.overlays, [{ clip: "sting.webm", at: "scene-1", position: "center", scale: 0.6 }]);
  assert.deepEqual(normaliseNiche({ id: "kopi", name: "Kopi", topic: "Kopi" }, "kopi.json").overlays, []);
  assert.throws(() => normaliseNiche({ id: "kopi", name: "Kopi", topic: "Kopi", overlays: [{ clip: "a.mov", at: "never" }] }, "kopi.json"), { kind: "invalid_input", message: /kopi\.json: `overlays`\[0\]\.at/ });
});

async function withClips(work) {
  return withFolder(async (folder) => {
    const nichesFolder = join(folder, "niches");
    await mkdir(nichesFolder);
    const inputs = join(folder, "in");
    await mkdir(inputs);
    for (const name of ["sting.webm", "logo.mov", "notes.txt"]) await writeFile(join(inputs, name), "clip");
    const output = join(folder, "out");
    await mkdir(output);
    return work({ folder, nichesFolder, inputs, output });
  });
}

test("render_video lays the overlays it is given, resolved inside the input folders, and says when they start", async () => {
  await withClips(async ({ inputs, output }) => {
    const runProcess = createFakeFfmpeg();
    const run = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output, SHORT_VIDEO_INPUT_DIRS: inputs }, { fetchImpl: createRoutingFetch(openAiRoutes({ voiceSeconds: 20 })), runProcess });
    const result = await run("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, overlays: [{ clip: "logo.mov" }, { clip: "sting.webm", at: "scene-2", position: "top", scale: 0.5 }, { clip: "logo.mov", at: "cta" }] }, AS_TOOL);
    assert.deepEqual(result.data.overlays.map(({ clip, at, position }) => [clip, at, position]), [["logo.mov", "hook", "full"], ["sting.webm", "scene-2", "top"], ["logo.mov", "cta", "full"]]);
    assert.equal(result.data.overlays[0].start_seconds, 0);
    assert.ok(result.data.overlays[1].start_seconds > 0 && result.data.overlays[2].start_seconds > result.data.overlays[1].start_seconds);
    const args = runProcess.runs[0].args;
    assert.ok(args.includes(`file:${join(inputs, "sting.webm")}`));
    assert.match(args[args.indexOf("-filter_complex") + 1], /\[layer3\]ass=/);
  });
});

test("render_video takes the niche's overlays unless the call gives its own, and an empty list means none", async () => {
  await withClips(async ({ nichesFolder, inputs, output }) => {
    await writeFile(join(nichesFolder, "kopi.json"), JSON.stringify({ id: "kopi", name: "Kopi", topic: "Kopi", overlays: [{ clip: "logo.mov", at: "outro", position: "bottom", scale: 0.4 }] }));
    const environment = { SHORT_VIDEO_OUTPUT_DIR: output, SHORT_VIDEO_INPUT_DIRS: inputs, SHORT_VIDEO_NICHES_DIR: nichesFolder };
    const filtersOf = async (args) => {
      const runProcess = createFakeFfmpeg();
      const result = await createRunner(environment, { fetchImpl: createRoutingFetch(openAiRoutes({ voiceSeconds: 20 })), runProcess })("render_video", { niche: "kopi", script: SAMPLE_SCRIPT, ...args }, AS_NODE);
      return { filters: runProcess.runs[0].args[runProcess.runs[0].args.indexOf("-filter_complex") + 1], result };
    };
    const fromNiche = await filtersOf({});
    assert.match(fromNiche.filters, /\[layer0\]\[clip0\]overlay=x=\(W-w\)\/2:y=H-h-H\*0\.14/);
    assert.deepEqual(fromNiche.result.data.overlays.map(({ clip, position }) => [clip, position]), [["logo.mov", "bottom"]]);
    assert.match((await filtersOf({ overlays: [{ clip: "sting.webm", position: "center" }] })).filters, /overlay=x=\(W-w\)\/2:y=\(H-h\)\/2/);
    const none = await filtersOf({ overlays: [] });
    assert.doesNotMatch(none.filters, /overlay=/);
    assert.deepEqual(none.result.data.overlays, []);
  });
});

test("overlay clips must be .mov or .webm files inside the allowed folders; nothing is rendered otherwise", async () => {
  await withClips(async ({ inputs, output }) => {
    const runProcess = createFakeFfmpeg();
    const run = createRunner({ SHORT_VIDEO_OUTPUT_DIR: output, SHORT_VIDEO_INPUT_DIRS: inputs }, { fetchImpl: createRoutingFetch(openAiRoutes()), runProcess });
    const attempt = (overlays) => run("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, overlays }, AS_NODE);
    await assert.rejects(attempt([{ clip: "missing.mov" }]), { kind: "not_found" });
    await assert.rejects(attempt([{ clip: "/etc/passwd" }]), { kind: "not_found" });
    await assert.rejects(attempt([{ clip: "notes.txt" }]), { kind: "invalid_input" });
    await assert.rejects(attempt([{ clip: "logo.mov", at: "nowhere" }]), { kind: "invalid_input", message: /\.at must be/ });
    await assert.rejects(run("render_video", { niche: "fakta-unik", script: { ...SAMPLE_SCRIPT, call_to_action: undefined }, overlays: [{ clip: "logo.mov", at: "cta" }] }, AS_NODE), { kind: "invalid_input" });
    assert.equal(runProcess.runs.length, 0);
    assert.deepEqual(await readdir(output), []);
  });
});
