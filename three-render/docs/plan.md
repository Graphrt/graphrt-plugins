# three-render: plan

Goal: a generic plugin for 3D animation (three.js) that becomes a layer in the `short-video` pipeline, which today is
2D only (ASS/libass + ffmpeg, 9:16 1080x1920 at 30 fps). Rendering is local: no model call, no network, no cost.

## Stage 1 (this PR): research and prototype
Done and measured, see [render-path-benchmark.md](render-path-benchmark.md).

| Decision | Choice | Why |
|----------|--------|-----|
| Render path | headless-gl (WebGL 1) on Mesa software GL in a private Xvfb, three.js **r162** pinned, in a child process | 5 to 7 times faster than Chromium + SwiftShader; 10 s of 1080x1920 at 30 fps in 3 to 4 s on 24 cores, 5 to 7 s on 4 |
| Frames | `pose(t)` then `render` per frame, `t = frame / fps`; nothing reads a clock | Deterministic and as fast as the machine allows |
| Scene input | `scene` JSON: `template`, `params`, `colors`, `duration`, `fps`, `width`, `height`, `background` | What the task asks for; every field validated and bounded |
| Templates | JSON files (`templates/`, plus `THREE_RENDER_TEMPLATES_DIR`), never code: parameters, colour tokens, camera, lights, objects, keyframe and spin tracks | A client adds a look by adding a file. Nothing in a template or request is evaluated |
| Output | `mp4` (H.264), `webm` (VP9 + alpha), `mov` (ProRes 4444 + alpha), and a one-frame PNG preview | Alpha formats lay over a short-video clip with ffmpeg's `overlay` (tested). A PNG sequence was left out: the output folder helper writes single files |
| Safety | Pictures only from `THREE_RENDER_INPUT_DIRS` (realpath allowlist), outputs only new files via staging, caps on duration (30 s), fps (60), size (4096), pixels, objects, text; timeout with SIGKILL; ffmpeg whitelists for pictures | Same model as the `ffmpeg` plugin |

Templates shipped: `text-3d` (bevelled headline, bounce-in, ring, push-in), `product-spin` (picture or stand-in shape on a
turntable, optional title), `logo-reveal` (logo swinging out of the dark inside a ring, optional brand name).

### Not in stage 1
- No change to `short-video`. The overlay is shown with ffmpeg in the integration test only.
- Windows and macOS are untested (headless-gl is expected to publish prebuilds for them and to need no Xvfb there; neither was checked).
- The native addon is not packed per platform yet (see below). The status is `experimental` for that reason.

## Stage 2
1. **Packaging of `gl`** (blocks a release). Options, cheapest first:
   a. teach `scripts/pack-plugins.mjs` to run `prebuild-install --platform --arch` per platform for plugins that list a
      `native_prebuilds` field, and name the tarballs per platform like `image-tools`;
   b. vendor the five platforms' `webgl.node` prebuilds (the Linux one is 2.6 MB) under `lib/native/<platform>-<arch>/` and load the right one;
   c. add the Chromium engine below as the default where the addon is missing.
2. **Chromium engine** behind the same `render_scene` (an `engine: auto | gl | chromium` setting): WebGL 2, newest three.js,
   no X server; 74 ms/frame with `toDataURL`. Reuse the `web-browser` plugin's Playwright setup. Also the way out if
   headless-gl stops being maintained.
3. **short-video layer**: `render_video` gets `overlays: [{template, params, start, duration, position}]`. Each overlay
   is rendered here as an alpha clip (`webm`, 30 fps, same 1080x1920) and composited by the plugin's existing ffmpeg
   graph between the motion layer and the captions. Needs the two plugins to agree on a clip file in the shared
   output folder; the plugin keeps the files as the interface so neither imports the other. Niche JSON gets a
   `three_overlays` block (template, params, when) so a niche, not code, picks the 3D look.
4. **More templates and objects**: stat counter, 3D chart bars (data in `params`), device mockup with a screen picture,
   extruded SVG logos. Needs a typeface option (`font` param from a folder) for non-Latin text.
5. **PNG sequence** output (alpha, for external compositing) once the output helper can create a folder.
6. **Environment lighting** (a small built-in HDR through PMREM) if headless-gl's WebGL 1 allows it, so metals look right.

## Risks
| Risk | Mitigation |
|------|------------|
| three.js is held at r162 (WebGL 1) | Pinned and tested; the Chromium engine lifts it |
| headless-gl maintenance | Chromium fallback in stage 2; the worker boundary keeps the engine swappable |
| Software GL differs from a GPU in tiny ways | Intentional: the plugin always uses software GL, so output does not depend on the machine |
| Native addon crash | It runs in a child process; a crash is an error, not a plugin crash |
| A hung render | Timeout and SIGKILL of the worker; Xvfb stopped in `finally`; ffmpeg ends when its stdin closes |
