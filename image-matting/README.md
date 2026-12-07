# image-matting

**Status:** stable · **ToS risk:** none. Local only; unit-tested with a stub model and run end to end through graphrt serve on real photos with the pinned models during the build. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that **removes the background of an image** on this machine:
a product photo, a garment, a person. It runs salient object segmentation models (IS-Net and U^2-Net, the models
[rembg](https://github.com/danielgatis/rembg) publishes) on ONNX Runtime, with no API and no per image cost.

The image comes in as a graphrt file value and the result goes back as one: graphrt keeps the PNG in its workspace
(in the user's own directory with `--workspace-per-user`), so later nodes, the end node and `GET /v1/files/content`
use it like any other file. It is the first plugin of the catalog written in Python.

## Features
- **`remove_background`:** `image` (a file value), `model`, `output` (`cutout`: a transparent PNG, `mask`: the
  grayscale mask), `background` (put the cutout on a solid color such as `#ffffff`), `crop` and `padding` (crop to
  the object). Outputs `image` (file), `width`, `height`, `coverage` (share of the image the object covers, near 0
  when nothing was found) and `model`.

| Model | Download | Notes |
|-------|----------|-------|
| `isnet-general-use` (default) | 170 MiB | Sharpest edges, about 3 s for a 900 x 1200 photo on 8 CPU cores |
| `silueta` | 42 MiB | U^2-Net pruned, close to the full model |
| `u2netp` | 4.4 MiB | Fastest, softer edges |

## Prerequisites
- graphrt 0.11.0 or newer (file values for plugins, `permissions.files`).
- graphrt prepares the Python environment itself (`environment` in the manifest: CPython 3.12.8 and the hashed
  `requirements.txt`, installed from wheels only with a pinned `uv`). Nothing to install by hand.
- Run it with a workspace (`--workspace <dir>`): that is where graphrt keeps the result.

## Installation
```bash
graphrt plugin install image-matting
graphrt plugin prepare image-matting      # optional: build the Python environment ahead of the first run
```

## Configuration
| Variable | Default | Meaning |
|----------|---------|---------|
| `IMAGE_MATTING_MODEL_DIR` | `~/.graphrt/models/image-matting` | Where model files are kept. Mount a volume here in containers |
| `IMAGE_MATTING_OFFLINE` | (unset) | `1`: never download; a model that is not in the directory fails with `model_missing` |
| `IMAGE_MATTING_THREADS` | ONNX Runtime default | CPU threads per inference |

Pass them with `plugin_env` in `graphrt.yaml` or the process environment.

## Quick Start
The photo comes in as a file of the run (`sys.files`): serve the example, upload the photo, run it. (`graphrt run`
cannot pass a file as an input: JSON shaped like a file value stays plain data.)
```bash
export GRAPHRT_API_KEY=dev-key
graphrt serve image-matting/example.yaml --plugins . --workspace ./ws --workspace-api key
curl -X PUT -H "Authorization: Bearer $GRAPHRT_API_KEY" --data-binary @shirt.jpg \
  "http://127.0.0.1:8080/v1/files/content?path=uploads/shirt.jpg"
curl -H "Authorization: Bearer $GRAPHRT_API_KEY" -H "Content-Type: application/json" \
  -d '{"files":["workspace:uploads/shirt.jpg"]}' http://127.0.0.1:8080/v1/workflows/example/runs
```
The run's `outputs.image` is the cutout, a file value whose `reference` is `workspace:outputs/<photo name>-cutout.png`; fetch it
with `GET /v1/files/content?ref=<reference>`.

In a workflow:
```yaml
- id: cutout
  type: image-matting.remove_background
  image: "{{#start.photo#}}"
  background: "#ffffff"
  crop: true
  padding: 16
```

## Safety
- **Model weights** come from pinned `https://` URLs (rembg's GitHub release `v0.0.0`, redirects must stay https),
  are capped at their known size and are used only when their SHA-256 equals the pinned value. A file that does not
  match is deleted, a cached file that no longer matches is downloaded again. Downloads go to a temporary file and
  are renamed into place.
- **Files:** the plugin never opens a path from the workflow. graphrt hands it a read only copy of the image (after
  its own image check: real type, no EXIF or GPS, downscaled) in a directory of that request, and stores the PNG the
  plugin writes back into the workspace, checking it really is a PNG.
- **Decompression bombs:** at most 64 megapixels are decoded.
- **Network:** only for the first download of a model. Set `IMAGE_MATTING_OFFLINE=1` with prepared models to forbid it.
- **Agents vs nodes:** a node only. Agents can call it through a `workflow` node.

## Errors
| Kind | When |
|------|------|
| `invalid_input` | `image` is not one file value, or not an image the plugin can read |
| `invalid_config` | Unknown `model` or `output`, a bad `background` color or `padding` |
| `model_download` | The model could not be downloaded (retryable) |
| `model_checksum` | The downloaded model does not match its pinned SHA-256 |
| `model_missing` | `IMAGE_MATTING_OFFLINE=1` and the model is not in the model directory |

## Changelog
All notable changes to this plugin. Versions match the `image-matting-v<version>` tags and GitHub Releases, and
dates are the release dates (UTC).

### [1.0.0] - Unreleased

#### Changed
- First production release (stable). Audited; Pillow updated to 13.0.0 (79 advisories fixed), image pixel and byte caps enforced before decoding.

### [0.1.1] - Unreleased

#### Fixed
- The Quick Start and `example.yaml` used `graphrt run --input photo=@shirt.jpg`, which cannot pass a file (the run
  fails with `input photo: expected File, got string`). They now serve the example, upload the photo and run it
  with the upload as `sys.files`.

### [0.1.0] - Never released

#### Added
- `remove_background`: cut the subject of a photo out of its background on this machine, as a PNG file value.

## License
Apache-2.0. The models are rembg's releases of U^2-Net (Apache-2.0) and IS-Net (Apache-2.0).
