# Checked with the real graphrt CLI

The plugins were run with a `graphrt` built from the graphrt repository (`Graphrt/graphrt`, `main` at fc00aa0, `cargo build --release -p graphrt-cli`,
`graphrt 0.12.1`), not with the Desktop app's AppImage. The plugin folders were linked into one directory used as `--plugins`
(the `warning: ... requests plaintext secrets` lines of other installed plugins are left out below).

## `graphrt plugin info`
```
$ graphrt plugin info three-render --plugins <dir>
three-render 0.2.0 (process)
3D animation templates (3D text, product spin, logo reveal) rendered with three.js to mp4 or transparent webm/mov/PNG sequence, on the CPU, locally
  node three-render.list_templates - List scene templates (outputs: data, next_cursor)
  node three-render.render_preview - Render one frame of a 3D scene (outputs: data, next_cursor)
  node three-render.render_scene - Render a 3D scene to video (outputs: data, next_cursor)
  tool three-render/list_templates
  tool three-render/render_scene
  tool three-render/render_preview
```
`graphrt plugin list` shows `short-video 0.3.0` with `plan_overlays` among its nodes and tools. **There is no `graphrt plugin run`:** the subcommands are
`list`, `install`, `search`, `publish`, `remove`, `info`, `prepare` and `new` (`error: unrecognized subcommand 'run'`). Plugins run inside a workflow, so they were run with `graphrt validate` and `graphrt run`.

## `graphrt validate` and `graphrt run`
```
three-render/example.yaml: ok (3 nodes, 2 edges)                       # graphrt run: lists the 3 templates
three-render/examples/short-video-3d-title.yaml: ok (5 nodes, 4 edges)
three-render/examples/short-video-niche-3d.yaml: ok (9 nodes, 7 edges)
short-video/example.yaml: ok (3 nodes, 2 edges)                         # graphrt run: shows the fakta-unik niche
```

### The niche-driven workflow, end to end
```
$ export THREE_RENDER_OUTPUT_DIR=~/clips SHORT_VIDEO_OUTPUT_DIR=~/clips SHORT_VIDEO_NICHES_DIR=three-render/examples/niche-3d
$ graphrt run three-render/examples/short-video-niche-3d.yaml --plugins <dir> -i niche=kopi-3d -i "script:=$(tr -d '\n' < three-render/examples/niche-3d/script.json)"
{
  "video": ".../kopi-3d-20261204-155552-b35390c4.mp4",
  "overlays": [
    { "clip": "kopi-3d-3d-1-20261204-155539-f388400a.webm", "at": "scene-1", "start_seconds": 2.4, "position": "full" },
    { "clip": "kopi-3d-3d-2-20261204-155543-6fdf9c14.webm", "at": "cta", "start_seconds": 10.8, "position": "center" }
  ]
}
done in 47561 ms, 0 tokens
```
Seven nodes ran: `plan_overlays` (free), an `iteration` over its two scenes (`three-render.render_scene` each) and `render_video` with `preview: true` and `drawn` set to the iteration's output. (An earlier
version of the workflow joined the clips with two `code` nodes, 9 nodes; `render_video`'s `drawn` argument made them unnecessary, which is what lets a ready-made agent do it: agents may not use `code`.)
Two transparent webm clips, a 15 s 1080x1920 video, its cover and details file were written; no OpenAI call was made. Wall time is dominated by drawing and encoding the two clips and the video: 16.6 s in the first run, 47.6 s in the
last one, when the machine was busy with other work.
A frame of the result shows the "Kafein" 3D title (the first scene's headline, in the niche's accent colour) under the captions, and the 3D emblem with `@kopi3d` at the call to action.

## What worked, and what core graphrt does not offer
Worked as they are, with no workaround: a plugin node taking a whole object from a selector (`scene: "{{#each.item.scene#}}"`, `drawn: "{{#each.output#}}"`), the
`iteration` container with a plugin node in its body and the container's `output` list passed to a plugin node, and plugin environment variables passed through from the shell.

What is missing in core, stated as it is:
- **A plugin cannot call another plugin or ask the host to run a node.** The process protocol has `initialize`, `node.run`, `tool.call` and the trigger watch, and a plugin has no
  request to the host to run another plugin's node. So `short-video.render_video` cannot itself render a niche's 3D scene by calling `three-render`; the chaining has to be a
  workflow, as above. With such a call (or a "sub-run" the plugin could ask for) a niche's `scene` overlays could be rendered inside the single `render_video` call and the
  three nodes would shrink to one.
- **No `graphrt plugin run`** (see above): there is no way to call one plugin node from the command line without writing a workflow.
- **`--inputs-json` takes a file (or `-` for stdin), not inline JSON**; `-i key:=json` is the inline form.
- **Resolved on the repository side:** the rules for ready-made agents now let an agent declare `uses_plugins` (see `CONTRIBUTING.md`), so `make-short-video-3d` and `buat-video-pendek-3d`
  use `three-render` nodes and the `iteration` step; both validate with `graphrt validate`. The Desktop app has to understand the new `uses_plugins` field to offer them only when the companion plugin is installed;
  the field is in `graphrt-agents.json`, which the runtime never reads, and that app change is not part of this repository.
