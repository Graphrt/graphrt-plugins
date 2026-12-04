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
- Windows and macOS: not supported (see the owner's decision below).
- The native `gl` binary is not shipped in the tarball (see below).

## Owner's decisions after stage 1
- `three-render` stays **experimental** and **Linux only**. No per-platform binary bundles. On other systems `render_scene` and
  `render_preview` return `setup_required` that says so; `list_templates` still works. README, status reason and root README row say it.
- The `gl` binary is fetched after install: `npm run setup` (runs `gl`'s own `prebuild-install`; tested on an unpacked release tarball) or `npm ci`
  from a checkout. A render without it returns `setup_required` with that instruction.

## Stage 2 (done in this PR): the short-video layer
`short-video` 0.2.0 reads overlay clips; `three-render` stays a separate plugin and the clip file is the whole interface.

| Piece | How |
|-------|-----|
| Config | An `overlays` list: `{clip, at, position, scale}`. In the niche file (the same clip on every video of the niche) or as `render_video`'s `overlays` argument (replaces the niche's; `[]` means none). Up to 4 |
| When | `at`: seconds, or `hook`, `scene-N`, `cta`, `outro` (last 1.2 s), resolved from the script's own timing; a moment the script lacks is `invalid_input` |
| Where in the picture | Over the gradient, under the captions. `full` covers 1080x1920; `top` / `center` / `bottom` place a smaller clip (`scale` of the width) |
| Clips | `.mov` or `.webm` with alpha from the input folders or the output folder; ffmpeg gets `-protocol_whitelist file`, a QuickTime/Matroska demuxer whitelist, and the VP9 decoder for webm alpha |
| Per video | A workflow renders a clip per video with `three-render.render_scene` and passes `{{...file_name}}`; the example is `examples/short-video-3d-title.yaml` |
| Tests | short-video: configuration, timing, filter graph, niche, operation (fake ffmpeg). three-render: both plugins for real, a clip becomes a layer at scene 2, and a niche picks a clip |

Measured end to end: [render-path-benchmark.md](render-path-benchmark.md#end-to-end-with-short-video).

## Stage 3 (done): the rest of stage 2's list
- **PNG sequence** (`format: png_sequence`): a new folder of `frame-%06d.png` with alpha and a `sequence.json`, claimed with an exclusive `mkdir` and filled by one rename, size-capped.
- **Niche-driven 3D layers**: `scene` overlays in the niche file, filled with the video's words (`plan_overlays`), drawn by a workflow, laid by `render_video`.
  Free to try with `render_video`'s new `preview: true`. The whole workflow runs end to end with `graphrt run`: [graphrt-cli-check.md](graphrt-cli-check.md).
- **Real CLI check**: `graphrt plugin info`, `validate` and `run` with a graphrt built from source. What graphrt core lacks (a plugin cannot call a plugin; no `plugin run`) is in that file.

## Later
1. **Chromium engine** behind the same `render_scene` (`engine: auto | gl | chromium`): WebGL 2, newest three.js, no X server, which would
   also be the way to Windows and macOS without bundling an addon. 74 ms/frame with `toDataURL`. Only if the owner lifts "Linux only".
2. **One call instead of a workflow** for niche scenes, if graphrt lets a plugin ask the host to run another plugin's node (see graphrt-cli-check.md).
3. ~~A ready-made short-video agent with 3D layers~~ done: `uses_plugins` in `graphrt-agents.json` (agents `make-short-video-3d`, `buat-video-pendek-3d`).
4. **More templates and objects**: stat counter, 3D chart bars (data in `params`), device mockup with a screen picture,
   extruded SVG logos; a `font` parameter for non-Latin text.
5. ~~PNG sequences as short-video overlays~~ done: `<folder>/sequence.json` as a clip, frames checked.
6. **Environment lighting** (a small built-in HDR through PMREM) if WebGL 1 allows it, so metals look right.

## Risks
| Risk | Mitigation |
|------|------------|
| three.js is held at r162 (WebGL 1) | Pinned and tested; the Chromium engine lifts it |
| headless-gl maintenance | Chromium engine later (see Later); the worker boundary keeps the engine swappable |
| Software GL differs from a GPU in tiny ways | Intentional: the plugin always uses software GL, so output does not depend on the machine |
| Native addon crash | It runs in a child process; a crash is an error, not a plugin crash |
| An overlay clip is not 1080x1920 for `full` | It is scaled to the frame (stretched); render it at 1080x1920 |
| A hung render | Timeout and SIGKILL of the worker; Xvfb stopped in `finally`; ffmpeg ends when its stdin closes |
