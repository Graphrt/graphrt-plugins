# three-render

**Status:** experimental · **ToS risk:** none. Local only and Linux only by decision: renders verified live on Ubuntu x86_64 (Xvfb + Mesa software GL); Windows and macOS refuse to render, and the native `gl` binary is fetched after install (`npm run setup`), not bundled per platform. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin for **3D animation with [three.js](https://threejs.org)**, drawn on
the CPU, locally, with no GPU, no network and no paid call. A scene is a **template** (a JSON file: 3D text, a product
spin, a logo reveal, or your own) plus a few parameters, a duration, a frame rate, a size and colours. The result is a
video file: `mp4`, or `webm` / `mov` with a **transparent background** to lay over another video, such as a
[`short-video`](../short-video/) clip (9:16, 1080x1920, 30 fps).

```
scene JSON ──> template (JSON) ──> three.js scene, posed at t = frame / fps ──> headless-gl (software OpenGL) ──> ffmpeg ──> mp4 | webm | mov
```

10 s of 1080x1920 at 30 fps takes about 3 to 4 s on a 24-core desktop and 5 to 7 s on 4 cores. How that was chosen, and
what was measured against Chromium: [docs/render-path-benchmark.md](docs/render-path-benchmark.md). What comes next:
[docs/plan.md](docs/plan.md).

> **Experimental, and Linux only.** By decision, `three-render` renders on **Linux** (with Xvfb and Mesa) and
> nowhere else for now: on Windows and macOS `render_scene` and `render_preview` return `setup_required` (`list_templates` still works).
> The plugin does **not** bundle the native `gl` binary per platform: after installing it you run `npm run setup` once
> (see Installation). Rendering has been run on Ubuntu x86_64 only.

## Features
- **`list_templates`:** the templates with their parameters, colours and defaults; faults in your own template files are listed in `problems`.
- **`render_scene`:** renders a scene to `mp4` (H.264), `webm` (VP9 with alpha), `mov` (ProRes 4444 with alpha) or `png_sequence`
  (a new folder of `frame-000001.png ...` with alpha, plus a `sequence.json` with the frame rate and size, for compositing elsewhere:
  `ffmpeg -framerate 30 -i <folder>/frame-%06d.png ...`).
  `supersample: 2` draws at twice the size and averages down for smoother edges.
- **`render_preview`:** one frame as a PNG (alpha kept) to check colours and layout before a full render.

Full operation reference: [OPERATIONS.md](OPERATIONS.md).

### A scene
```json
{
  "scene": {
    "template": "text-3d",
    "params": { "text": "Diskon 50%", "depth": 0.4 },
    "colors": { "primary": "#ffcc00", "background": "#0b1020" },
    "duration": 5, "fps": 30, "width": 1080, "height": 1920,
    "background": "transparent"
  },
  "format": "webm"
}
```
Everything but `template` is optional and defaults to the template's value (9:16, 1080x1920, 30 fps, 4 to 6 s).
`background` is a `#hex` colour or `transparent` (needs `webm`, `mov` or `png_sequence`). Limits: 30 s, 60 fps, 64 to 4096 px a side,
`width x height x supersample²` at most 4096², `mp4` and `webm` need even sizes.

### Shipped templates
| Template | What it does | Parameters |
|----------|--------------|------------|
| `text-3d` | A bevelled 3D headline that spins in with a bounce, over a slow ring, with a gentle push-in | `text`, `depth` |
| `product-spin` | A product picture on a card (or a stand-in shape) turning on a turntable ring, optional title | `image`, `title`, `turns_per_second` |
| `logo-reveal` | A logo (or a stand-in emblem) swinging out of the dark inside a ring, with an optional brand name | `image`, `text` |

Text uses three.js's bundled Helvetiker Bold typeface, so Latin letters only. Pictures (`image`) are PNG, JPEG or WebP files
inside `THREE_RENDER_INPUT_DIRS`, shrunk to 1024 px on the long side; a PNG with a transparent background looks best.

### Writing your own template
Put a `.json` file in `THREE_RENDER_TEMPLATES_DIR` (a file named like a shipped template replaces it). Start from
[`templates/text-3d.json`](templates/text-3d.json). A template has:

| Field | Meaning |
|-------|---------|
| `id`, `title`, `description` | `id` is lowercase letters, digits and `-`, and is what `scene.template` names |
| `parameters` | `{name: {type, default, ...}}`; types `string` (`maxLength`), `number` and `integer` (`minimum`, `maximum`), `boolean`, `color`, `image`. Every parameter needs a `default` (`""` for an optional image) |
| `colors` | `{name: "#hex"}` the request may override; `background` is the default background |
| `defaults` | `duration`, `fps`, `width`, `height` |
| `camera` | `fov`, `position`, `look_at`, and `animations` on `position.x/y/z` |
| `lights` | `ambient`, `hemisphere`, `directional` or `point`, each with `color`, `intensity`, `position` |
| `objects` | `text`, `box`, `sphere`, `torus-knot`, `torus`, `plane`, `cylinder`, `image-plane`, `image-box`, each with `id`, `position`, `rotation` (radians), `scale`, `material` (`standard` or `basic`: `color`, `emissive`, `metalness`, `roughness`, `opacity`) and `animations` |

In any value, the string `"{{name}}"` is replaced by that parameter's typed value and `"$name"` by that colour. An object
with `"if": "name"` (or `"!name"`) is drawn only when the parameter is set (or empty): that is how a template swaps a
picture for a stand-in. Animations are `{property, keyframes: [[seconds, value], ...], easing}` or
`{property, spin: turnsPerSecond}` (rotations only). Keyframe seconds may be negative (from the end) or `"end"`; properties
are `position.x|y|z`, `rotation.x|y|z`, `scale.x|y|z` (multiplies the base scale), `scale.all` and `opacity`; easings are
`linear`, `easeInQuad`, `easeOutQuad`, `easeInOutQuad`, `easeOutCubic`, `easeInOutCubic`, `easeOutBack`, `easeOutExpo`. A
template is checked by resolving it with its own defaults, so a bad file is reported in `list_templates` instead of
failing a render. Nothing in a template is ever run as code.

### A 3D layer in a short-video
`short-video`'s `render_video` takes **overlay clips**: transparent videos laid over its background and under the captions, at a
moment of the script (`hook`, `scene-N`, `cta`, `outro` or a number of seconds). Render the clip here with
`background: "transparent"` and `format: "webm"` (small) or `"mov"` (ProRes 4444), 1080x1920, then pass its file name:

```yaml
- id: title
  type: three-render.render_scene
  scene: { template: text-3d, params: { text: "FAKTA UNIK" }, duration: 3, background: transparent }
  format: webm
- id: video
  type: short-video.render_video
  niche: fakta-unik
  script: "{{#script.data#}}"
  overlays: [{ clip: "{{#title.data.file_name#}}", at: scene-1 }]
```
Or set it once for a whole niche, with no per-video step: render a brand clip, keep it in `SHORT_VIDEO_INPUT_DIRS`, and add
`"overlays": [{"clip": "brand-sting.webm", "at": "hook", "position": "center", "scale": 0.7}]` to the niche file. Use one folder as
`THREE_RENDER_OUTPUT_DIR` and `SHORT_VIDEO_OUTPUT_DIR` (or list the three-render folder in `SHORT_VIDEO_INPUT_DIRS`) so short-video can read what
this plugin wrote. The plugins never call each other; the clip file is the whole interface. A complete workflow:
[examples/short-video-3d-title.yaml](examples/short-video-3d-title.yaml). The overlay field reference is in the
[short-video README](../short-video/README.md#3d-and-other-overlay-clips); the integration tests are
`test/short-video-overlay.test.mjs`. Measured end to end: [docs/render-path-benchmark.md](docs/render-path-benchmark.md#end-to-end-with-short-video).

**A niche that draws its own 3D layers per video:** list `scene` overlays in the niche file, with the video's own words as placeholders
(`{title}`, `{scene.1.headline}`, `{niche.handle}`, `{niche.accent}`...). short-video's `plan_overlays` fills them in for each script, a workflow
renders each scene with `three-render.render_scene` in an `iteration`, and `render_video` lays the clips. No per-client code: the niche JSON is the
configuration. The full workflow, which runs end to end with `graphrt run` (free, with `preview: true`), is
[examples/short-video-niche-3d.yaml](examples/short-video-niche-3d.yaml) with [examples/niche-3d/](examples/niche-3d/). The ready-made short-video agents **Make a short video with 3D layers** / **Buat video pendek dengan lapisan 3D** do the same behind two questions. A `png_sequence` result is a short-video overlay too (`<folder>/sequence.json`). See the
[short-video README](../short-video/README.md#3d-layers-that-follow-the-videos-content) and [docs/graphrt-cli-check.md](docs/graphrt-cli-check.md).

To lay a clip over any other video by hand: `ffmpeg -i base.mp4 -i clip.mov -filter_complex "[0][1]overlay=format=auto" out.mp4`
(for webm read the alpha with `-c:v libvpx-vp9` before its `-i`).

## Prerequisites
- Node.js 22 or newer.
- `ffmpeg` and `ffprobe` (with libx264; libvpx-vp9 for `webm`; the `prores_ks` encoder for `mov`), or `THREE_RENDER_FFMPEG_BINARY` / `THREE_RENDER_FFPROBE_BINARY`.
- **Linux:** `Xvfb` (`apt install xvfb`) and Mesa's software OpenGL (on Debian and Ubuntu `libgl1-mesa-dri` and `libglx-mesa0`;
  not yet tried on a minimal server image). The plugin starts its own private Xvfb for each render and stops it afterwards.
- `gl` (headless-gl) is pinned to 10.0.0-rc.1, which has no install-time `node-gyp` and ships its own prebuilt software renderer (ANGLE with SwiftShader) for Node 22 and newer; the Xvfb and Mesa packages above remain the supported setup and cost nothing if unused. It is a release candidate: the pin moves to the final 10.x when it is published.
- **Linux only** (see the note at the top). Other systems are not supported and not tested.

## Installation
```bash
graphrt plugin install three-render      # or ./three-render from a checkout
cd <the plugin folder> && npm run setup  # once: downloads the prebuilt binary of the `gl` package (needs network, once)
```
The release tarball contains three.js r162 and the `gl` package, but not its native binary (`gl` fetches it in an npm install script, and the
catalog packs with `--ignore-scripts`; shipping one binary per platform was ruled out). `npm run setup` runs `gl`'s own `prebuild-install` for
this machine. From a checkout, `npm ci` does the same. Until it has run, every render returns `setup_required` with this instruction.

## Configuration
| Variable | Default | Meaning |
|----------|---------|---------|
| `THREE_RENDER_OUTPUT_DIR` | (none) | Existing folder for the rendered files (required to render). Outputs can be read back as inputs |
| `THREE_RENDER_INPUT_DIRS` | (none) | Comma-separated folders (absolute or `~/...`) the pictures may be read from, subfolders included |
| `THREE_RENDER_TEMPLATES_DIR` | (none) | Folder with your own template `.json` files |
| `THREE_RENDER_MAX_INPUT_BYTES` | 64 MiB | Largest picture |
| `THREE_RENDER_MAX_OUTPUT_BYTES` | 1 GiB | Largest output; a bigger one is removed and the call fails |
| `THREE_RENDER_TIMEOUT_MS` | `600000` | Longest render (5000 to 880000); the worker is killed when it passes |
| `THREE_RENDER_FFMPEG_BINARY`, `THREE_RENDER_FFPROBE_BINARY` | `ffmpeg`, `ffprobe` on `PATH` | Absolute paths to the programs |
| `THREE_RENDER_XVFB_BINARY` | `Xvfb` on `PATH` | Absolute path to Xvfb (Linux) |
| `THREE_RENDER_DISPLAY` | `virtual` | `virtual`: a private Xvfb per render (Linux; the same pixels everywhere). `inherit`: draw on the session's display (`DISPLAY`), for a machine with no Xvfb |

Settings for the desktop app are in [graphrt-settings.json](graphrt-settings.json). The plugin is local only: no network access and no secrets are requested, and nodes have no `access_token`.

## Quick Start
```bash
mkdir -p ~/three/in ~/three/out
export THREE_RENDER_OUTPUT_DIR=~/three/out THREE_RENDER_INPUT_DIRS=~/three/in
graphrt run three-render/example.yaml --plugins .          # lists the templates
```
A render node in a workflow:
```yaml
- id: clip
  type: three-render.render_scene
  scene: { template: text-3d, params: { text: "Halo" }, duration: 4 }
  format: mp4
```

## Pricing
Free. Everything runs on this machine: no API, no account, no model call.

## Agent policy
- Every operation is also an agent tool. None is `nodeOnly`: the tools only **write new files** in `THREE_RENDER_OUTPUT_DIR`
  (setting it is the opt-in) and read pictures from `THREE_RENDER_INPUT_DIRS`; nothing is sent anywhere. Effects: `list_templates` is `read`,
  `render_scene` and `render_preview` are `write`. No `send`, no `pay`, so no `*_TOOL_ALLOW_*` variable.
- A tool chooses a template and values for the parameters that template declares, all validated and bounded; it cannot pass code, a path
  outside the allowed folders, a shader, or arbitrary ffmpeg options. Unknown scene fields, parameters and colours are refused.

## Safety
- **Files:** pictures must be regular files with a `png`, `jpg`, `jpeg` or `webp` extension inside `THREE_RENDER_INPUT_DIRS` (or the output folder), checked after `realpath` on both sides; other paths, symlinks out and `../` get `not_found`. ffmpeg decodes them with `-protocol_whitelist file`, a demuxer whitelist and `-max_pixels`; a picture is refused above 8192x8192.
- **Outputs:** ffmpeg writes into a private `.staging-*` folder inside the output folder with `-n`; only a finished file is hard-linked to its generated name. Nothing is overwritten, and failed, cancelled or timed-out renders leave nothing behind.
- **Caps:** duration 30 s, 60 fps, 4096 px a side, pixel budget, 40 objects, 8 lights, 80 characters of text, 64 keyframes a track, 12 tracks an object, template files 64 KiB.
- **Isolation:** the drawing runs in a child process with a timeout and SIGKILL on cancel; the private Xvfb has no network socket and is stopped afterwards. Paths outside the allowed folders are redacted from error messages.
- **No code from data:** templates and scenes are plain data; nothing in them is evaluated.

## Errors
| Kind | When |
|------|------|
| `setup_required` | Not Linux, the `gl` binary is not set up (`npm run setup`), ffmpeg or Xvfb is missing, no OpenGL context could be made, or `THREE_RENDER_OUTPUT_DIR` is unset |
| `invalid_input` | A bad scene (unknown field, parameter or colour, a value out of bounds), a transparent background with `mp4`, a PNG sequence over `THREE_RENDER_MAX_OUTPUT_BYTES`, odd sizes with `mp4` / `webm`, a template that does not resolve |
| `not_found` | Unknown template, or a picture that is missing or outside the allowed folders |
| `timeout` / `cancelled` | The render passed `THREE_RENDER_TIMEOUT_MS` or was cancelled; nothing is kept |
| `plugin_error` | The renderer or ffmpeg failed for another reason (its last message is included) |

## Tests
`npm test` in the plugin folder, or at the repo root. The unit tests need only `npm ci`. `test/short-video-overlay.test.mjs` also needs ffmpeg with libass and the `gradients` source (short-video's real-render requirement). The integration tests draw real frames
and skip unless the machine is Linux with ffmpeg, Xvfb and the built `gl` addon (`THREE_RENDER_TESTS_REQUIRED=1` makes a missing
piece a failure instead of a skip).

## Changelog
All notable changes to this plugin. Versions match the `three-render-v<version>` tags and GitHub Releases; dates are the release dates (UTC).

### [0.2.2-experimental.1] - Unreleased

#### Changed
- Held back from production: this plugin is `experimental` (unofficial access, scraping or unverified signing), so it is released as a pre-release (beta channel) only. Earlier 0.x versions are withdrawn from the marketplace's stable channel; copies already installed keep working.

### [0.2.1] - Unreleased

#### Changed
- Audit fixes (input limits and safer defaults); the plugin stays `experimental`.

## License
Apache-2.0. three.js is MIT; the bundled Helvetiker typeface is under the MgOpen licence that ships with it; `gl` (headless-gl) is BSD-2-Clause.
