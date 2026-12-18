/** The operations over the real definition, with a fake worker and a fake display: arguments, files, cleanup, errors. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile, readdir, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { AS_NODE, AS_TOOL, createFakeDisplay, createFakeRunner, withRunner } from "./helpers.mjs";

const SCENE = { template: "text-3d", params: { text: "Halo" }, duration: 1, fps: 10, width: 540, height: 960 };

async function withFakes(options, work) {
  const runner = createFakeRunner(options?.runner);
  const display = createFakeDisplay();
  return withRunner({ dependencies: { runProcess: runner.runProcess, startDisplay: display.startDisplay }, environment: options?.environment }, (context) => work({ ...context, runner, display }));
}

test("list_templates lists the shipped templates with their parameters", () =>
  withFakes({}, async ({ runOperation }) => {
    const { data } = await runOperation("list_templates", {}, AS_TOOL);
    assert.deepEqual(data.templates.map((template) => template.id), ["logo-reveal", "product-spin", "text-3d"]);
    assert.equal(data.templates.find((template) => template.id === "text-3d").parameters.text.default, "GRAPHRT");
    assert.deepEqual(data.problems, []);
  }));

test("render_scene writes the file under a generated name and tells the worker what to draw", () =>
  withFakes({}, async ({ runOperation, outputDirectory, runner, display }) => {
    const { data } = await runOperation("render_scene", { scene: SCENE, output_name: "my clip" }, AS_TOOL);
    assert.match(data.file_name, /^my-clip-.*\.mp4$/);
    assert.equal(data.path, join(outputDirectory, data.file_name));
    assert.equal((await stat(data.path)).size, 100);
    assert.deepEqual(await readdir(outputDirectory), [data.file_name], "no staging folder is left behind");
    assert.deepEqual({ ...data, path: undefined, file_name: undefined, size_bytes: undefined }, {
      path: undefined, file_name: undefined, size_bytes: undefined,
      template: "text-3d", format: "mp4", width: 540, height: 960, fps: 10, duration_seconds: 1, frames: 10, has_alpha: false, render: { frames: 3, total_ms: 42 },
    });
    const [job] = runner.jobs;
    assert.equal(job.format, "mp4");
    assert.equal(job.supersample, 1);
    assert.deepEqual(job.times, Array.from({ length: 10 }, (_, frame) => frame / 10));
    assert.equal(job.scene.objects.find((sceneObject) => sceneObject.id === "title").text, "Halo");
    assert.equal(job.scene.background, "#101820");
    assert.deepEqual(job.programs, { ffmpegCommand: "ffmpeg", ffprobeCommand: "ffprobe" });
    assert.equal(job.outputPath.endsWith("output.mp4"), true);
    assert.equal(runner.requests[0].command, process.execPath);
    assert.equal(job.display, ":77");
    assert.deepEqual(display.events.map(([event]) => event), ["start", "stop"]);
  }));

test("the format defaults to mp4; a node and a tool get the same result", () =>
  withFakes({}, async ({ runOperation, runner }) => {
    const asNode = await runOperation("render_scene", { scene: SCENE }, AS_NODE);
    const asTool = await runOperation("render_scene", { scene: SCENE }, AS_TOOL);
    assert.equal(asNode.data.format, "mp4");
    assert.deepEqual(runner.jobs[0].scene, runner.jobs[1].scene);
    assert.equal(asTool.data.frames, 10);
  }));

test("a transparent background needs an alpha format; webm and mov keep the alpha", () =>
  withFakes({}, async ({ runOperation, runner }) => {
    const transparent = { ...SCENE, background: "transparent" };
    await assert.rejects(runOperation("render_scene", { scene: transparent }, AS_TOOL), { kind: "invalid_input", message: /needs a format with alpha/ });
    assert.equal(runner.requests.length, 0, "nothing was started");
    const webm = await runOperation("render_scene", { scene: transparent, format: "webm" }, AS_TOOL);
    assert.equal(webm.data.has_alpha, true);
    assert.match(webm.data.file_name, /\.webm$/);
    const mov = await runOperation("render_scene", { scene: transparent, format: "mov", supersample: 2 }, AS_TOOL);
    assert.match(mov.data.file_name, /\.mov$/);
    assert.equal(runner.jobs[1].supersample, 2);
  }));

test("bad requests are refused before anything is drawn", () =>
  withFakes({}, async ({ runOperation, runner, outputDirectory }) => {
    const cases = [
      [{ scene: { ...SCENE, template: "nope" } }, "not_found", /no template named "nope"/],
      [{ scene: { ...SCENE, params: { text: "x".repeat(41) } } }, "invalid_input", /scene\.params\.text/],
      [{ scene: { ...SCENE, duration: 31 } }, "invalid_input", /scene\.duration/],
      [{ scene: { ...SCENE, width: 541 } }, "invalid_input", /even width and height/],
      [{ scene: { ...SCENE, width: 4096, height: 4096 }, supersample: 2 }, "invalid_input", /more than/],
      [{ scene: "{broken" }, "invalid_input", /scene/],
      [{ scene: { ...SCENE, shell: "ls" } }, "invalid_input", /not a known field/],
      [{ scene: SCENE, format: "gif" }, "invalid_input", /format/],
      [{ scene: SCENE, supersample: 3 }, "invalid_input", /supersample/],
      [{}, "invalid_input", /scene/],
    ];
    for (const [args, kind, message] of cases) await assert.rejects(runOperation("render_scene", args, AS_TOOL), { kind, message });
    assert.equal(runner.requests.length, 0);
    assert.deepEqual(await readdir(outputDirectory), []);
  }));

test("pictures must be allowed image files inside the input folders", () =>
  withFakes({}, async ({ runOperation, inputDirectory, outputDirectory, runner }) => {
    const scene = { template: "logo-reveal", params: { image: "logo.png" }, duration: 1, fps: 10, width: 540, height: 960 };
    await assert.rejects(runOperation("render_scene", { scene }, AS_TOOL), { kind: "not_found" });
    await writeFile(join(inputDirectory, "logo.png"), "png bytes");
    await runOperation("render_scene", { scene }, AS_TOOL);
    const [job] = runner.jobs;
    assert.deepEqual(job.scene.images, [join(inputDirectory, "logo.png")]);
    assert.equal(job.scene.objects.find((sceneObject) => sceneObject.id === "logo").image, join(inputDirectory, "logo.png"));

    await writeFile(join(inputDirectory, "logo.txt"), "text");
    await assert.rejects(runOperation("render_scene", { scene: { ...scene, params: { image: "logo.txt" } } }, AS_TOOL), { kind: "invalid_input" });
    await assert.rejects(runOperation("render_scene", { scene: { ...scene, params: { image: "../../etc/passwd.png" } } }, AS_TOOL), { kind: "not_found" });
    await mkdir(join(outputDirectory, "elsewhere"));
    await symlink("/etc/hostname", join(inputDirectory, "link.png"));
    await assert.rejects(runOperation("render_scene", { scene: { ...scene, params: { image: "link.png" } } }, AS_TOOL), { kind: "not_found" });
    assert.equal(runner.requests.length, 1, "refused pictures never reach the worker");
  }));

test("render_preview draws one PNG frame, clamps the time to the clip and keeps transparency", () =>
  withFakes({}, async ({ runOperation, runner }) => {
    const preview = await runOperation("render_preview", { scene: { ...SCENE, background: "transparent" }, time: 99 }, AS_TOOL);
    assert.match(preview.data.file_name, /^text-3d-preview-.*\.png$/);
    assert.deepEqual([preview.data.format, preview.data.time_seconds, preview.data.width, preview.data.height], ["png", 1, 540, 960]);
    assert.deepEqual(runner.jobs[0].times, [1]);
    assert.equal(runner.jobs[0].format, "png");
    await runOperation("render_preview", { scene: SCENE }, AS_TOOL);
    assert.deepEqual(runner.jobs[1].times, [1], "default time is 1 s");
    await runOperation("render_preview", { scene: { ...SCENE, duration: 0.5 } }, AS_TOOL);
    assert.deepEqual(runner.jobs[2].times, [0.5]);
  }));

test("a failed render is operation_failed with the worker's message, and leaves nothing behind", () =>
  withFakes({ runner: { exitCode: 1, stderr: "ffmpeg failed (exit 1): Unknown encoder" } }, async ({ runOperation, outputDirectory, display }) => {
    await assert.rejects(runOperation("render_scene", { scene: SCENE }, AS_TOOL), { kind: "plugin_error", message: /The render failed: ffmpeg failed \(exit 1\): Unknown encoder/ });
    assert.deepEqual(await readdir(outputDirectory), []);
    assert.deepEqual(display.events.map(([event]) => event), ["start", "stop"], "the display is stopped after a failure too");
  }));

test("a machine without the renderer is setup_required, with the fix", () =>
  withFakes({ runner: { exitCode: 2, stderr: "could not create an OpenGL context" } }, async ({ runOperation }) => {
    await assert.rejects(runOperation("render_scene", { scene: SCENE }, AS_TOOL), { kind: "setup_required", message: /could not create an OpenGL context.*npm ci.*Xvfb/s });
  }));

test("paths outside the allowed folders are redacted from a worker's message", () =>
  withFakes({ runner: { exitCode: 1, stderr: "cannot open /home/someone/secret/file.png" } }, async ({ runOperation }) => {
    await assert.rejects(runOperation("render_scene", { scene: SCENE }, AS_TOOL), (failure) => !failure.message.includes("/home/someone/secret"));
  }));

test("an empty output file is an error and is removed", () =>
  withFakes({ runner: { outputBytes: 0 } }, async ({ runOperation, outputDirectory }) => {
    await assert.rejects(runOperation("render_scene", { scene: SCENE }, AS_TOOL), { kind: "plugin_error", message: /empty file/ });
    assert.deepEqual(await readdir(outputDirectory), []);
  }));

test("THREE_RENDER_DISPLAY=inherit draws on the session's display; other values are refused", () =>
  withFakes({ environment: { THREE_RENDER_DISPLAY: "inherit" } }, async ({ runOperation, runner, display }) => {
    await runOperation("render_scene", { scene: SCENE }, AS_TOOL);
    assert.equal(runner.jobs[0].display, null);
    assert.deepEqual(display.events, []);
  }));

test("a bad environment is invalid_input", () =>
  withFakes({ environment: { THREE_RENDER_DISPLAY: "gpu" } }, async ({ runOperation }) => {
    await assert.rejects(runOperation("list_templates", {}, AS_TOOL), { kind: "invalid_input", message: /THREE_RENDER_DISPLAY must be one of/ });
  }));

test("custom templates from THREE_RENDER_TEMPLATES_DIR can be rendered", () =>
  withFakes({}, async ({ runOperation, templatesDirectory, runner }) => {
    await writeFile(join(templatesDirectory, "badge.json"), JSON.stringify({
      id: "badge", title: "Badge", description: "A sphere", parameters: { size: { type: "number", default: 1, minimum: 0.5, maximum: 3 } },
      objects: [{ id: "ball", type: "sphere", radius: "{{size}}" }],
    }));
    await runOperation("render_scene", { scene: { template: "badge", params: { size: 2 }, duration: 1, fps: 10, width: 540, height: 960 } }, AS_TOOL);
    assert.equal(runner.jobs[0].scene.objects[0].radius, 2);
  }));

test("off Linux, rendering is setup_required with the reason, and listing templates still works", () =>
  withFakes({}, async () => {
    const runner = createFakeRunner();
    await withRunner({ dependencies: { runProcess: runner.runProcess, platform: "win32" } }, async ({ runOperation, outputDirectory }) => {
      for (const operation of ["render_scene", "render_preview"]) {
        await assert.rejects(runOperation(operation, { scene: SCENE }, AS_TOOL), { kind: "setup_required", message: /renders on Linux only for now/ });
      }
      assert.equal(runner.requests.length, 0);
      assert.deepEqual(await readdir(outputDirectory), []);
      assert.equal((await runOperation("list_templates", {}, AS_TOOL)).data.templates.length, 3);
    });
  }));

// The plugin renders on Linux only, by decision (see the README). The other tests stand in for Linux with fakes on every system; this
// one cannot on Windows, where renaming the staged folder onto the claimed empty one is refused (EPERM).
test("png_sequence makes a new folder of numbered frames with a sequence.json, and nothing else is left", { skip: process.platform === "win32" ? "three-render renders on Linux only, and Windows does not rename a folder onto an existing empty one" : false }, () =>
  withFakes({}, async ({ runOperation, outputDirectory, runner }) => {
    const { data } = await runOperation("render_scene", { scene: { ...SCENE, background: "transparent" }, format: "png_sequence", output_name: "clip" }, AS_TOOL);
    assert.match(data.file_name, /^clip-\d{8}-\d{6}-[0-9a-f]{8}$/);
    assert.equal(data.path, join(outputDirectory, data.file_name));
    assert.deepEqual([data.frames, data.frame_pattern, data.format, data.has_alpha, data.size_bytes], [10, "frame-%06d.png", "png_sequence", true, 1000]);
    assert.deepEqual(await readdir(outputDirectory), [data.file_name], "no staging folder is left behind");
    const names = (await readdir(data.path)).sort();
    assert.deepEqual(names, [...Array.from({ length: 10 }, (_, index) => `frame-${String(index + 1).padStart(6, "0")}.png`), "sequence.json"]);
    assert.deepEqual(JSON.parse(await readFile(join(data.path, "sequence.json"), "utf8")), { pattern: "frame-%06d.png", start_number: 1, frames: 10, fps: 10, width: 540, height: 960, alpha: true });
    assert.equal(runner.jobs[0].format, "png_sequence");
    assert.match(runner.jobs[0].outputPath, /frames[\\/]frame-%06d\.png$/);
  }));

test("a sequence with missing frames, or over the size cap, is refused and removed", () =>
  withFakes({ runner: { missingFrames: 2 } }, async ({ runOperation, outputDirectory }) => {
    await assert.rejects(runOperation("render_scene", { scene: SCENE, format: "png_sequence" }, AS_TOOL), { kind: "plugin_error", message: /wrote 8 frames, expected 10/ });
    assert.deepEqual(await readdir(outputDirectory), []);
  }));

test("a sequence over THREE_RENDER_MAX_OUTPUT_BYTES is invalid_input and removed", () =>
  withFakes({ runner: { outputBytes: 2000 }, environment: { THREE_RENDER_MAX_OUTPUT_BYTES: "10240" } }, async ({ runOperation, outputDirectory }) => {
    await assert.rejects(runOperation("render_scene", { scene: SCENE, format: "png_sequence" }, AS_TOOL), { kind: "invalid_input", message: /over the 10240-byte limit/ });
    assert.deepEqual(await readdir(outputDirectory), []);
  }));

test("a PNG sequence with too many frames is refused before anything is rendered or written", () =>
  withFakes({}, async ({ runOperation, outputDirectory, runner }) => {
    await assert.rejects(runOperation("render_scene", { scene: { ...SCENE, duration: 30, fps: 60 }, format: "png_sequence" }, AS_TOOL), { kind: "invalid_input", message: /at most 900 frames/ });
    await assert.rejects(runOperation("render_scene", { scene: { ...SCENE, duration: 20, fps: 30, width: 4096, height: 4096 }, format: "png_sequence" }, AS_TOOL), { kind: "invalid_input", message: /too much to disk/ });
    assert.equal(runner.jobs.length, 0);
    assert.deepEqual(await readdir(outputDirectory), []);
  }));
