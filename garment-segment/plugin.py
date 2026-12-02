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


def _number(config, key, default, low, high):
    value = config.get(key, default)
    if value in (None, ""):
        return default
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
    stem = os.path.splitext(os.path.basename(str(source_name or "image")))[0]
    return stem or "image"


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
    data = read_file(image)
    await ctx.progress("segmenting", {"categories": len(options.categories)})
    try:
        result = await asyncio.to_thread(segment.segment, data, options)
    except segment.SegmentError as error:
        raise PluginError(error.message, kind=error.kind, retryable=error.retryable) from None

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
