/** Scenes in a niche that follow the video's content: placeholders, planning, plan_overlays, preview renders. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { normaliseNiche } from "../lib/niche.mjs";
import { findUnknownPlaceholders, planOverlays } from "../lib/overlay-plan.mjs";
import { normaliseOverlays } from "../lib/overlays.mjs";
import { normaliseScript } from "../lib/script.mjs";
import { AS_NODE, AS_TOOL, SAMPLE_SCRIPT, createFakeFfmpeg, createRoutingFetch, createRunner, withFolder } from "./helpers.mjs";

const script = normaliseScript(SAMPLE_SCRIPT);
const nicheWith = (overlays, extra = {}) => normaliseNiche({ id: "kopi", name: "Kopi Nusantara", topic: "Kopi", visual: { accent: "#FACC15", handle: "@kopi", palette: ["#111111", "#222222", "#333333"] }, overlays, ...extra }, "kopi.json");

test("a niche scene overlay keeps its template and gets defaults; clip and scene together, or neither, are refused", () => {
  assert.deepEqual(normaliseOverlays([{ scene: { template: "text-3d", params: { text: "{title}" } }, at: "scene-1" }]), [{ scene: { template: "text-3d", params: { text: "{title}" } }, format: "webm", at: "scene-1", position: "full", scale: 0.8 }]);
  assert.equal(normaliseOverlays([{ scene: { template: "text-3d" }, format: "mov" }])[0].format, "mov");
  const bad = [
    [[{ clip: "a.mov", scene: { template: "text-3d" } }], /exactly one of clip/],
    [[{ scene: "text-3d" }], /scene must be an object/],
    [[{ scene: {} }], /scene\.template must be the id/],
    [[{ scene: { template: "text-3d", script: "x" } }], /unknown field `script`/],
    [[{ scene: { template: "text-3d", params: [] } }], /params must be an object/],
    [[{ scene: { template: "text-3d" }, format: "gif" }], /format must be one of webm, mov/],
    [[{ clip: "a.mov", format: "mov" }], /format only applies to a scene/],
  ];
  for (const [raw, message] of bad) assert.throws(() => normaliseOverlays(raw), { kind: "invalid_input", message });
});

test("placeholders are checked when the niche is read", () => {
  assert.deepEqual(findUnknownPlaceholders([{ text: "{title} {scene.2.headline:20} {niche.palette.3} {niche.name}" }, { a: ["{hook}"] }]), []);
  assert.deepEqual(findUnknownPlaceholders({ text: "{titel} {scene.0.headline} {scene.1.color} {niche.secret} {niche.palette.9} {}" }), ["{titel}", "{scene.0.headline}", "{scene.1.color}", "{niche.secret}", "{niche.palette.9}", "{}"]);
  assert.throws(() => nicheWith([{ scene: { template: "text-3d", params: { text: "{titel}" } } }]), { kind: "invalid_input", message: /kopi\.json: `overlays`\[0\]\.scene has unknown placeholders \{titel\}/ });
});

test("planning fills the video's words into each scene and separates finished clips", () => {
  const niche = nicheWith([
    { clip: "brand.webm", at: "outro" },
    { scene: { template: "text-3d", params: { text: "{scene.1.headline}", depth: 0.5 }, colors: { primary: "{niche.accent}", accent: "{niche.palette.2}" }, duration: 3 }, at: "scene-1" },
    { scene: { template: "logo-reveal", params: { text: "{niche.handle}" }, background: "#101010" }, format: "mov", at: "cta", position: "center", scale: 0.6 },
  ]);
  const { static: staticClips, clips } = planOverlays(niche.overlays, { niche, script });
  assert.deepEqual(staticClips, [{ clip: "brand.webm", at: "outro", position: "full", scale: 0.8 }]);
  assert.equal(clips.length, 2);
  assert.deepEqual(clips[0], {
    index: 0, output_name: "kopi-3d-1", format: "webm", at: "scene-1", position: "full", scale: 0.8,
    scene: { background: "transparent", template: "text-3d", params: { text: "Gas Bawang", depth: 0.5 }, colors: { primary: "#FACC15", accent: "#222222" }, duration: 3 },
  });
  assert.deepEqual([clips[1].output_name, clips[1].format, clips[1].position, clips[1].scene.params.text, clips[1].scene.background], ["kopi-3d-2", "mov", "center", "@kopi", "#101010"]);
});

test("text is cut at a word boundary with {name:N}, and a placeholder with no text is an error", () => {
  const niche = nicheWith([{ scene: { template: "text-3d", params: { text: "{title:14}" } } }]);
  assert.equal(planOverlays(niche.overlays, { niche, script }).clips[0].scene.params.text, "Kenapa Bawang");
  const noHandle = normaliseNiche({ id: "x", name: "X", topic: "X", overlays: [{ scene: { template: "logo-reveal", params: { text: "{niche.handle}" } } }] }, "x.json");
  assert.throws(() => planOverlays(noHandle.overlays, { niche: noHandle, script }), { kind: "invalid_input", message: /overlays\[0\]\.scene\.params\.text: \{niche\.handle\} has no text/ });
  const withoutCta = nicheWith([{ scene: { template: "text-3d", params: { text: "{call_to_action}" } } }]);
  assert.throws(() => planOverlays(withoutCta.overlays, { niche: withoutCta, script: { ...script, call_to_action: "" } }), { message: /\{call_to_action\} has no text/ });
  const noScene = nicheWith([{ scene: { template: "text-3d", params: { text: "{scene.9.headline}" } } }]);
  assert.throws(() => planOverlays(noScene.overlays, { niche: noScene, script }), { message: /\{scene\.9\.headline\} has no text/ });
});

async function withNiche(overlays, work) {
  return withFolder(async (folder) => {
    const niches = join(folder, "niches");
    const output = join(folder, "out");
    await mkdir(niches);
    await mkdir(output);
    await writeFile(join(niches, "kopi.json"), JSON.stringify({ id: "kopi", name: "Kopi Nusantara", topic: "Kopi", overlays }));
    return work({ niches, output });
  });
}

test("plan_overlays returns the scenes to render and the ready clips, free and without writing anything", async () => {
  await withNiche([{ clip: "brand.webm" }, { scene: { template: "text-3d", params: { text: "{title:20}" } }, at: "scene-2" }], async ({ niches, output }) => {
    const fetchImpl = createRoutingFetch([]);
    const result = await createRunner({ SHORT_VIDEO_NICHES_DIR: niches, SHORT_VIDEO_OUTPUT_DIR: output }, { fetchImpl })("plan_overlays", { niche: "kopi", script: SAMPLE_SCRIPT }, AS_TOOL);
    assert.deepEqual([result.data.niche, result.data.total, result.data.static.length, result.data.clips.length], ["kopi", 2, 1, 1]);
    assert.deepEqual(result.data.clips[0].scene, { background: "transparent", template: "text-3d", params: { text: "Kenapa Bawang Bikin" } });
    assert.equal(fetchImpl.calls.length, 0);
    assert.deepEqual(await readdir(output), []);
    assert.deepEqual((await createRunner({ SHORT_VIDEO_NICHES_DIR: niches }, {})("plan_overlays", { niche: "fakta-unik", script: SAMPLE_SCRIPT }, AS_NODE)).data, { niche: "fakta-unik", clips: [], static: [], total: 0 });
  });
});

test("render_video takes the drawn clips of the niche's scenes in order, and refuses a mismatch with an explanation", async () => {
  await withNiche([{ clip: "brand.webm", at: "outro" }, { scene: { template: "text-3d", params: { text: "{title}" } }, at: "scene-1" }, { scene: { template: "logo-reveal" }, at: "cta", position: "center", scale: 0.5 }], async ({ niches, output }) => {
    for (const name of ["brand.webm", "t1.webm", "t2.webm"]) await writeFile(join(output, name), "clip");
    const runProcess = createFakeFfmpeg();
    const run = createRunner({ SHORT_VIDEO_NICHES_DIR: niches, SHORT_VIDEO_OUTPUT_DIR: output }, { fetchImpl: createRoutingFetch([]), runProcess });
    const call = (extra) => run("render_video", { niche: "kopi", script: SAMPLE_SCRIPT, preview: true, ...extra }, AS_NODE);
    await assert.rejects(call({}), { kind: "invalid_input", message: /2 overlays that are scenes.*0 drawn clips were given.*plan_overlays.*render_scene.*`drawn`/s });
    await assert.rejects(call({ drawn: [{ file_name: "t1.webm" }] }), { message: /1 drawn clip was given/ });
    await assert.rejects(call({ drawn: [{ file_name: "t1.webm" }, {}] }), { message: /drawn\[1\] must be a result of three-render\.render_scene/ });
    assert.equal(runProcess.runs.length, 0);
    const done = await call({ drawn: [{ file_name: "t1.webm", path: "ignored" }, { file_name: "t2.webm" }] });
    assert.deepEqual(done.data.overlays.map(({ clip, at, position }) => [clip, at, position]), [["brand.webm", "outro", "full"], ["t1.webm", "scene-1", "full"], ["t2.webm", "cta", "center"]]);
    // Scenes are not accepted in a call's own overlays list.
    await assert.rejects(call({ overlays: [{ scene: { template: "text-3d" } }] }), { message: /overlays\[0\]\.scene is only for a niche/ });
  });
});

test("drawn clips without scene overlays in the niche are refused", async () => {
  await withNiche([{ clip: "brand.webm" }], async ({ niches, output }) => {
    const run = createRunner({ SHORT_VIDEO_NICHES_DIR: niches, SHORT_VIDEO_OUTPUT_DIR: output }, { fetchImpl: createRoutingFetch([]), runProcess: createFakeFfmpeg() });
    await assert.rejects(run("render_video", { niche: "kopi", script: SAMPLE_SCRIPT, preview: true, drawn: [{ file_name: "x.webm" }] }, AS_NODE), { message: /the niche has no scene overlays/ });
  });
});

test("preview renders a silent video with even caption timing and no OpenAI call", async () => {
  await withFolder(async (folder) => {
    const fetchImpl = createRoutingFetch([]);
    const runProcess = createFakeFfmpeg();
    const result = await createRunner({ SHORT_VIDEO_OUTPUT_DIR: folder }, { fetchImpl, runProcess })("render_video", { niche: "fakta-unik", script: SAMPLE_SCRIPT, preview: true }, AS_NODE);
    assert.equal(fetchImpl.calls.length, 0);
    assert.equal(result.data.preview, true);
    assert.deepEqual([result.data.voice.provider, result.data.voice.voice], ["preview", "silent"]);
    assert.equal(result.data.duration_seconds, 15, "a short script is padded to the 15 s minimum, like a real one");
    assert.ok(result.data.caption_lines > 5);
    assert.equal(runProcess.runs.length, 2);
    assert.equal((await readdir(folder)).length, 3);
  });
});
