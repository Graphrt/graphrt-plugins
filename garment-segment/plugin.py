"""graphrt plugin `garment-segment`: one transparent PNG per garment category of the person in a photo.

The image arrives as a file value (manifest `permissions.files: [read, write]`), already checked by graphrt
(real type, no metadata, downscaled), and each cutout goes back as a file graphrt keeps in its workspace.
"""

import asyncio
import os

from graphrt_plugin import Plugin, PluginError, file_out, read_file

import segment

plugin = Plugin("garment-segment")

MAX_PADDING = 256
# Same as `limits.max_file_bytes` in the manifest: a larger file is refused before it is read into memory.
MAX_INPUT_BYTES = 32 * 1024 * 1024
MAX_STEM_CHARS = 80


def _number(config, key, default, low, high):
    value = config.get(key, default)
    if value in (None, ""):
        return default
    if isinstance(value, bool):
        raise PluginError(f"`{key}` must be a number, got `{value}`", kind="invalid_config")
    try:
        number = float(value)
    except (TypeError, ValueError):
        raise PluginError(f"`{key}` must be a number, got `{value}`", kind="invalid_config") from None
    if not low <= number <= high:
        raise PluginError(f"`{key}` must be between {low} and {high}", kind="invalid_config")
    return number


def _names(value):
    if value in (None, "", []):
        return None
    if isinstance(value, str):
        value = [part.strip() for part in value.split(",") if part.strip()]
    if not isinstance(value, list) or not all(isinstance(name, str) and name.strip() for name in value):
        raise PluginError("`categories` must be a list of category names", kind="invalid_config")
    return [name.strip() for name in value]


def options_from(config):
    """Node config to ``segment.Options``. Every problem is an ``invalid_config`` error."""
    prompts = config.get("prompts")
    if prompts not in (None, "") and not isinstance(prompts, dict):
        raise PluginError("`prompts` must be an object of category name -> list of prompts", kind="invalid_config")
    background = config.get("background")
    background = str(background).strip() if background not in (None, "") else None
    try:
        categories = segment.build_categories(_names(config.get("categories")), prompts or None)
        color = segment.parse_color(background) if background else None
    except segment.SegmentError as error:
        raise PluginError(error.message, kind=error.kind) from None
    padding = _number(config, "padding", 8, 0, MAX_PADDING)
    if padding != int(padding):
        raise PluginError("`padding` must be a whole number of pixels", kind="invalid_config")
    return segment.Options(
        categories=categories,
        min_score=_number(config, "min_score", 0.2, 0.01, 1.0),
        min_area=_number(config, "min_area", 0.002, 0.0, 0.5),
        padding=int(padding),
        background=color,
    )


def _image(config):
    image = config.get("image")
    if isinstance(image, list):
        if len(image) != 1:
            raise PluginError(f"`image` must be one file, got a list of {len(image)}", kind="invalid_input")
        image = image[0]
    if not isinstance(image, dict) or image.get("$file") is not True:
        raise PluginError("`image` must be a file value, e.g. \"{{#start.photo#}}\"", kind="invalid_input")
    return image


def _stem(source_name):
    """File name stem of the photo for the output names: no path, no odd characters, at most MAX_STEM_CHARS."""
    name = str(source_name or "image").replace("\\", "/")
    stem = os.path.splitext(os.path.basename(name))[0]
    stem = "".join(c if c.isalnum() or c in "-_" else "_" for c in stem).strip("_")[:MAX_STEM_CHARS]
    return stem or "image"


def _read_image(image):
    """Bytes of the photo, refused when it is larger than MAX_INPUT_BYTES."""
    path = image.get("path")
    if isinstance(path, str):
        try:
            size = os.path.getsize(path)
        except OSError as error:
            raise PluginError(f"the photo cannot be read: {error.strerror or error}", kind="invalid_input") from None
    else:
        size = len(str(image.get("data_base64") or "")) * 3 // 4
    if size > MAX_INPUT_BYTES:
        raise PluginError(f"the photo is {size // (1024 * 1024)} MiB, more than the {MAX_INPUT_BYTES // (1024 * 1024)} "
                          "MiB allowed: scale it down first", kind="invalid_input")
    try:
        return read_file(image)
    except OSError as error:
        raise PluginError(f"the photo cannot be read: {error.strerror or error}", kind="invalid_input") from None


def outputs_from(result, stem, write):
    """Node outputs of a ``segment.Result``. ``write(name, png)`` returns the file value of one cutout."""
    items = []
    for item in result.items:
        name = f"{stem}-{item.category}.png"
        items.append({
            "category": item.category,
            "score": item.score,
            "bbox": list(item.bbox),
            "area": item.area,
            "width": item.width,
            "height": item.height,
            "image": write(name, item.png),
        })
    return {
        "items": items,
        "categories": [item["category"] for item in items],
        "count": len(items),
        "width": result.width,
        "height": result.height,
        "subject_bbox": list(result.subject_bbox) if result.subject_bbox else None,
    }


@plugin.node("garment-segment.segment")
async def segment_node(ctx, req):
    image = _image(req.config)
    options = options_from(req.config)
    data = _read_image(image)
    await ctx.progress("segmenting", {"categories": len(options.categories)})
    try:
        result = await asyncio.to_thread(segment.segment, data, options)
    except segment.SegmentError as error:
        raise PluginError(error.message, kind=error.kind, retryable=error.retryable) from None
    except MemoryError:
        raise PluginError("not enough memory to cut out this photo (about 1.3 GiB are needed): use a smaller photo "
                          "or free memory", kind="out_of_memory") from None
    except Exception as error:  # noqa: BLE001 - a model or image library failure must reach the host with a clear kind
        raise PluginError(f"the garments could not be cut out ({type(error).__name__}: {error})",
                          kind="segment_failed") from None

    def write(name, png):
        if req.output_dir:
            path = req.output_path(name)
            with open(path, "wb") as handle:
                handle.write(png)
            return file_out(path, name=name, mime="image/png")
        return file_out(data=png, name=name, mime="image/png")

    return {"outputs": outputs_from(result, _stem(image.get("name")), write)}


if __name__ == "__main__":
    plugin.run()
