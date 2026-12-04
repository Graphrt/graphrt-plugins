# Render path benchmark: headless Chromium or headless-gl, without a GPU

Question: how does `three-render` draw three.js frames on a server with no GPU, one frame per timestamp (not in real
time), for a 10 s, 30 fps, 1080x1920 clip (300 frames)? Two paths were built and measured on the same scene.

**Result: headless-gl on software OpenGL (Mesa llvmpipe in a private Xvfb) is 5 to 7 times faster than Chromium with
SwiftShader, so the plugin uses it.** Chromium stays the planned fallback (see [plan.md](plan.md)).

## Setup
| | |
|---|---|
| Machine | Ubuntu, x86_64, 24 logical cores, 61 GB RAM. It does have an NVIDIA RTX 3070 Ti, which **no number below uses** (see "GPU check") |
| Scene | `scene.mjs` here: a `TorusKnotGeometry(1.6, 0.5, 256, 48)` (about 25k triangles) with `MeshStandardMaterial`, hemisphere + directional light, 1080x1920, no anti-aliasing, 300 frames, each frame posed from its own time `i / 30` |
| Encode | raw or PNG frames piped to `ffmpeg 7.0.2`, `libx264 -preset veryfast -pix_fmt yuv420p` (same in every run) |
| Metric | wall clock of the whole loop including the encode, divided by 300 |
| Scripts | [`benchmarks/chromium-swiftshader.mjs`](benchmarks/chromium-swiftshader.mjs), [`benchmarks/headless-gl.mjs`](benchmarks/headless-gl.mjs), [`benchmarks/scene.mjs`](benchmarks/scene.mjs) (each file starts with how to run it) |

## Results
Time per frame and total for the 300 frames. "4 cores" is `taskset -c 0-3` (and `LP_NUM_THREADS=4` for Mesa), to show what a small server does.

| Path | How a frame gets out | 24 cores | 4 cores |
|------|----------------------|----------|---------|
| **(b) headless-gl 8.1.6 + three r162, Xvfb + Mesa software GL** | `readPixels` into a Buffer, piped as raw RGBA | **11.0 ms, 3.3 s** | **26.9 ms, 8.1 s** (1 core: 64 ms, 60 frames) |
| (a) Chromium (Playwright 1.65.1) + SwiftShader + three r170, WebGL 2 | `canvas.toDataURL('image/png')`, decoded in Node, PNG piped to ffmpeg | 74.0 ms, 22.2 s | 147.8 ms, 44.3 s |
| (a) same | `locator.screenshot()` (PNG) | 211.9 ms, 63.6 s | not run |
| (a) same | `readPixels` in the page, base64 over CDP, raw RGBA | 213 ms, 63.9 s (60 frames with 4x MSAA: 295 ms) | 357 ms (60 frames) |

Reading the table:
- The cost is not the three.js code (about 2 ms to submit a frame in both); it is software rasterising 2 million pixels
  with PBR shading and reading them back. Mesa llvmpipe does that in the Node process; SwiftShader does it in a GPU
  process and the pixels then cross a browser boundary (readback, PNG or base64, CDP).
- In Chromium the cheapest capture is `toDataURL`; `readPixels` stalls the GPU process once per frame and is 3 times slower.
- headless-gl scales down gracefully: 4 cores still render 10 s of video in 8 s.

### The plugin end to end
`render_scene` of 10 s, 30 fps, 1080x1920, the shipped templates, through the real operation (worker process, private
Xvfb, ffmpeg), same machine:

| Template / format | 24 cores | 4 cores | Output |
|-------------------|----------|---------|--------|
| `text-3d` mp4 | 3.1 s (10.2 ms/frame) | 4.7 s (15.6 ms) | 1.0 MB |
| `product-spin` mp4 | 4.0 s (13.3 ms) | 7.1 s (23.7 ms) | 2.1 MB |
| `logo-reveal` mp4 | 4.0 s (13.2 ms) | 6.4 s (21.2 ms) | 1.8 MB |
| `text-3d` transparent, ProRes 4444 `.mov` | 5.8 s (19.4 ms) | 18.1 s (60.3 ms) | 76 MB |

The `.mov` is dominated by encoding and by size; `webm` (VP9 with alpha) is the smaller alpha format but needs
`-c:v libvpx-vp9` to read the alpha back in ffmpeg (see the README).

## GPU check
The machine has a GPU and a desktop session (`DISPLAY=:0`), and headless-gl uses whatever OpenGL it finds: against the
session display it ran at **5.5 ms/frame, which is the GPU and is not a "no GPU" number** and is left out. The
numbers above are from a private `Xvfb`, which has no GPU driver, with `LIBGL_ALWAYS_SOFTWARE=1` (Mesa llvmpipe).
Chromium was started with `--use-angle=swiftshader --enable-unsafe-swiftshader`, and the page reported
`ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)`. Unless `THREE_RENDER_DISPLAY=inherit`, the plugin always draws on its own
Xvfb with software GL on Linux, so a render gives the same pixels on a laptop with a GPU and on a server without one.

## Why not both in the plugin
| | headless-gl | Chromium + SwiftShader |
|---|---|---|
| Speed (above) | 11 ms/frame | 74 ms/frame |
| WebGL | **1 only, so three.js is held at r162** (r163 dropped WebGL 1). Pinned: `three@0.162.0` | 2, any three.js |
| Needs | An X server on Linux (the plugin starts a private `Xvfb -displayfd`; `gl()` returns `null` without a display); the native addon `gl` (a prebuilt `webgl.node`, fetched at `npm install`) | Chromium (about 150 MB, Playwright, same as the `web-browser` plugin); no X server |
| Anti-aliasing | None (`antialias` is ignored); the plugin offers `supersample: 2` (draw at 2x, average down) | MSAA works (slower) |
| Determinism | Two renders of the same scene give identical frames (tested) | Two capture modes gave an mp4 of the same size; byte comparison not done |
| Weight | One small process | A browser process tree per render |

Limits of the chosen path that templates must live with: no float textures or `WEBGL_*` extensions beyond WebGL 1's,
no PMREM / environment maps (so metals look dark; templates use low `metalness`), pictures become `DataTexture`s
(decoded by ffmpeg, at most 1024 px on the long side), text uses three's bundled Helvetiker Bold typeface (Latin only).

## End to end with short-video
`three-render` clip, then `short-video` `render_video` with the clip as an overlay (real ffmpeg, OpenAI faked, so no cost), a 29.2 s video
(1080x1920, voice 28 s). Same machine; one run each, wall clock, so expect noise of a second or two:

| Step | 24 cores | 4 cores |
|------|----------|---------|
| `render_video` without overlay (baseline) | 13.5 s | 27.0 s |
| `render_scene` `text-3d`, 4 s, transparent webm | 4.8 s | 6.3 s |
| `render_scene` `logo-reveal`, 4 s, transparent mov | 3.5 s | 8.7 s |
| `render_video` with 1 overlay (webm, full frame) | 16.3 s (+2.8 s) | 28.5 s (+1.5 s) |
| `render_video` with 2 overlays (webm full + mov centred) | 14.8 s (+1.4 s) | 30.5 s (+3.5 s) |

So a 3D layer costs about 5 s to make plus 1 to 3 s in the composite on a 24-core machine: 29 s of video with a 3D title in about 19 to 21 s
instead of 13.5 s. The clip is webm (VP9 encoding is most of its 4.8 s); the mov was quicker on 24 cores and is much larger on disk.

## Packaging the native addon
`gl` fetches its `webgl.node` in an npm `install` script. The repo packs tarballs with `npm ci --omit=dev --ignore-scripts`, and its
per-platform mechanism ([docs/catalog.md](../../docs/catalog.md#native-plugins)) is built for packages that ship the binary as an
`os`/`cpu`-filtered optional dependency (`@img/sharp-*`, `@duckdb/node-bindings-*`); `gl` is neither, so a packed tarball has
`node_modules/gl/package.json` but no `build/Release/webgl.node` (checked with `node scripts/pack-plugins.mjs three-render`).
**Decision (owner):** no per-platform bundles; Linux only. After install, `npm run setup` (which runs `node ../prebuild-install/bin.js` inside
`node_modules/gl`) downloads the binary; checked on an unpacked tarball. From a checkout, `npm ci` does it.
