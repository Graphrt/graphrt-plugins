# garment-segment

**Status:** beta · **ToS risk:** none. Local only; unit-tested with stub models, checked with the pinned models on 24 generated outfit photos and end to end through graphrt serve on 5 of them. See [plugin status](../README.md#plugin-status).

## Overview
A [graphrt](https://github.com/Graphrt/graphrt) plugin that **cuts each garment of the person in a photo out on its
own**: the hijab, the top, the trousers, the shoes, the bag, each as its own transparent PNG with a label, a score
and a bounding box. Use it to fill a wardrobe from old outfit photos, to tag a product photo of a model, or to send
one garment to a vision model or an image generator.

[image-matting](../image-matting/) removes the background and keeps the whole person. This plugin splits the person
into garments. Both run on this machine with ONNX Runtime, with no API and no per image cost.

How it works:

1. [OWLv2](https://huggingface.co/google/owlv2-base-patch16-ensemble) (open vocabulary detection) looks for a few
   English prompts per category ("a hijab", "a headscarf covering the hair", "a shirt", "trousers", ...) and for
   "a person". The largest confident person is the subject, detections outside it are dropped (people in the
   background).
2. [SlimSAM](https://huggingface.co/Zigeng/SlimSAM-uniform-77) (a pruned Segment Anything) turns each box into a
   pixel mask. Worn garments are clipped to the person's mask, the face is taken out.
3. Masks of one category are merged (two shoes are one `shoes` item). A pixel claimed by two categories goes to the
   smaller mask (a hijab over a tunic, a bag over trousers). Stray bits far smaller than the main part of a mask
   (a dark patch of floor next to a shoe) are dropped, so each cutout is cropped to its garment.

## Features
- **`segment`:** `image` (a file value), `categories` (default: all), `prompts` (your own categories or prompts),
  `min_score`, `min_area`, `padding`, `background`. Outputs:
  - `items`: one object per category found, in the order of `categories`:
    `{category, score, bbox: [x0, y0, x1, y1], area, width, height, image}`. `bbox` is in pixels of the photo,
    `area` is the share of the photo the garment covers, `image` is the PNG (a file value, `outputs/<name>-<category>.png`).
  - `categories` (names found), `count`, `width`, `height` (of the photo) and `subject_bbox` (the person, `null`
    when there is none: a flat lay or a product photo is segmented as a whole).

| Category | Default prompts |
|----------|-----------------|
| `hijab` | a hijab, a headscarf covering the hair, a jilbab |
| `hat` | a hat, a cap, a peci |
| `top` | a shirt, a blouse, a t-shirt, a top, a polo shirt, a tunic |
| `outerwear` | a jacket, a blazer, a coat, a cardigan, a hoodie |
| `dress` | a dress, a gown |
| `bottom` | trousers, a skirt, jeans, shorts, pants |
| `shoes` | a shoe, sneakers, sandals, high heels |
| `bag` | a handbag, a backpack, a tote bag, a clutch (not clipped to the person: it may hang beside them) |

`prompts` takes English prompts (up to 8 per category, 80 characters each). A default name gets your prompts
instead of its own, a new name adds a category: `prompts: { scarf: ["a scarf around the neck"], watch: ["a wrist watch"] }`.
At most 16 categories, one PNG each.

## Accuracy
Measured during the build on 24 generated full body outfit photos (Indonesian men and women, 10 with a hijab,
office, campus, party and street scenes), against a list of the visible garments of each photo:

| | Found | Missed | Extra |
|-|-------|--------|-------|
| All categories | 78 | 10 | 15 |
| `hijab` | 10 of 10 | 0 | 1 (a man's winter scarf) |
| `shoes` | 20 of 23 | 3 (dark shoes on a dark floor) | 0 |
| `bottom` | 19 of 19 | 0 | 4 (two are the halves of a dress) |

Read the cutouts, not only the labels:

- **Hijab** is its own category and works well, the face is cut out of it. A neck scarf is reported as `hijab` too.
- **Top vs outerwear:** a long tunic, an open shirt over a top or an overshirt may come back as `outerwear`, and an
  inner top under an open cardigan often comes back as a thin strip or not at all.
- **Dresses:** a one piece dress or a kebaya with a long skirt may come back as `top` + `bottom` or as `bottom`.
- **Bags worn on the back** show only their straps: the cutout is the straps, or the bag is missed.
- **One person:** only the main (largest, most confident) person is segmented.
- Edges follow SlimSAM's 256 x 256 mask, scaled up: good for a wardrobe thumbnail or a vision model, softer than
  [image-matting](../image-matting/) around hair and fringes.

About 5 to 10 s per photo on 8 CPU cores, about 1.3 GiB of memory while it runs.

## Prerequisites
- graphrt 0.11.0 or newer (file values for plugins, `permissions.files`).
- graphrt prepares the Python environment itself (`environment` in the manifest: CPython 3.12.8 and the hashed
  `requirements.txt` with ONNX Runtime, NumPy and Pillow, installed from wheels only with a pinned `uv`).
- Run it with a workspace (`--workspace <dir>`): that is where graphrt keeps the PNGs.
- About 625 MiB of disk for the models (downloaded on first use).

## Installation
```bash
graphrt plugin install garment-segment
graphrt plugin prepare garment-segment      # optional: build the Python environment ahead of the first run
```

## Configuration
| Variable | Default | Meaning |
|----------|---------|---------|
| `GARMENT_SEGMENT_MODEL_DIR` | `~/.graphrt/models/garment-segment` | Where model files are kept. Mount a volume here in containers |
| `GARMENT_SEGMENT_OFFLINE` | (unset) | `1`: never download; a model file that is not in the directory fails with `model_missing` |
| `GARMENT_SEGMENT_THREADS` | ONNX Runtime default | CPU threads per inference |

Pass them with `plugin_env` in `graphrt.yaml` or the process environment.

## Quick Start
The photo comes in as a file of the run (`sys.files`): serve the example, upload the photo, run it.
```bash
graphrt serve garment-segment/example.yaml --plugins . --workspace ./ws --workspace-api key
curl -X PUT -H "Authorization: Bearer $GRAPHRT_API_KEY" --data-binary @ootd.jpg \
  "http://127.0.0.1:8080/v1/files/content?path=uploads/ootd.jpg"
curl -H "Authorization: Bearer $GRAPHRT_API_KEY" -H "Content-Type: application/json" \
  -d '{"files":["workspace:uploads/ootd.jpg"]}' http://127.0.0.1:8080/v1/workflows/example/runs
```

In a workflow, one tagged wardrobe item per garment:
```yaml
- id: garments
  type: garment-segment.segment
  image: "{{#sys.files#}}"
  categories: [hijab, top, outerwear, dress, bottom, shoes, bag]
- id: each
  type: iteration
  iterator_selector: [garments, items]
  output_selector: [tag, structured_output]
# inside the iteration: an llm node with vision on [each, item, image], then knowledge-index
```

## Models and licenses
| File | Source (pinned revision) | Size | License |
|------|--------------------------|------|---------|
| OWLv2 base patch16 ensemble (`onnx/model.onnx`, `tokenizer.json`) | [Xenova/owlv2-base-patch16-ensemble](https://huggingface.co/Xenova/owlv2-base-patch16-ensemble), the ONNX export of [google/owlv2-base-patch16-ensemble](https://huggingface.co/google/owlv2-base-patch16-ensemble) | 586 MiB | Apache-2.0 |
| SlimSAM-77 uniform (`onnx/vision_encoder.onnx`, `onnx/prompt_encoder_mask_decoder.onnx`) | [Xenova/slimsam-77-uniform](https://huggingface.co/Xenova/slimsam-77-uniform), the ONNX export of [Zigeng/SlimSAM-uniform-77](https://huggingface.co/Zigeng/SlimSAM-uniform-77) | 38 MiB | Apache-2.0 |

- **Weights:** both models are released under Apache-2.0, which allows commercial use (keep the license and the
  notices). The ONNX exports are conversions of the same weights; their repos are pinned to one commit and every
  file to its SHA-256.
- **Training data** (as the model cards and papers state; not covered by the weights' license):
  - OWLv2: a CLIP backbone trained on web image and caption data (crawled pages and datasets such as YFCC100M),
    self-trained on Google's WebLI with pseudo boxes, and fine-tuned on public detection datasets (the model card
    names COCO and OpenImages). No garment specific dataset.
  - SlimSAM: pruned and distilled from Meta's SAM ViT-B (Apache-2.0) on 10 000 images of SA-1B. The SA-1B dataset
    itself has a research license; Meta released the SAM weights trained on it under Apache-2.0, and SlimSAM keeps
    that license.
  - Not used on purpose: clothing parsers trained on ATR, LIP or iMaterialist (research only data) and the SegFormer
    based ones (NVIDIA's non-commercial license), including `segformer_b2_clothes` and FASHN's human parser.
- Have your own legal review for a product: this table states what the model owners publish, it is not legal advice.

## Safety
- **Model files** come from pinned `https://huggingface.co/.../resolve/<commit>/...` URLs (redirects must stay https),
  are capped at their known size and are used only when their SHA-256 equals the pinned value. A file that does not
  match is deleted, a cached file that no longer matches is downloaded again. Downloads go to a temporary file and
  are renamed into place.
- **Text prompts** are tokenized by a small pure Python CLIP tokenizer (`clip_tokenizer.py`), checked against
  Hugging Face `tokenizers` on 3 000 random strings; no extra package.
- **Files:** the plugin never opens a path from the workflow. graphrt hands it a read only copy of the image (after
  its own image check: real type, no EXIF or GPS, downscaled) in a directory of that request, and stores the PNGs the
  plugin writes back into the workspace, checking they really are PNGs. At most 16 PNGs per run.
- **Decompression bombs:** at most 64 megapixels are decoded.
- **Network:** only for the first download of the models. Set `GARMENT_SEGMENT_OFFLINE=1` with prepared models to
  forbid it.
- **Agents vs nodes:** a node only. Agents can call it through a `workflow` node.

## Errors
| Kind | When |
|------|------|
| `invalid_input` | `image` is not one file value, or not an image the plugin can read |
| `invalid_config` | An unknown category, bad `prompts`, `min_score`, `min_area`, `padding` or `background` |
| `model_download` | A model file could not be downloaded (retryable) |
| `model_checksum` | A downloaded model file does not match its pinned SHA-256 |
| `model_missing` | `GARMENT_SEGMENT_OFFLINE=1` and a model file is not in the model directory |

## Changelog
All notable changes to this plugin. Versions match the `garment-segment-v<version>` tags and GitHub Releases, and
dates are the release dates (UTC).

### [0.1.0] - Unreleased

#### Added
- `segment`: one transparent PNG per garment category of the main person (hijab, hat, top, outerwear, dress,
  bottom, shoes, bag), with label, score and bounding box; custom categories through English `prompts`; OWLv2 and
  SlimSAM on ONNX Runtime, pinned by SHA-256.

## License
Apache-2.0. The models are Apache-2.0 (see [Models and licenses](#models-and-licenses)).
