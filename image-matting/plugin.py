"""graphrt plugin `image-matting`: remove the background of an image on this machine.

The image arrives as a file value (manifest `permissions.files: [read, write]`), already checked by graphrt
(real type, no metadata, downscaled), and the result goes back as a file graphrt keeps in its workspace.
"""

import asyncio
import os

from graphrt_plugin import Plugin, PluginError, file_out, read_file

import matting

plugin = Plugin("image-matting")

OUTPUTS = ("cutout", "mask")
MAX_PADDING = 1024
# Same as `limits.max_file_bytes` in the manifest: refuse a larger input before reading it into memory.
MAX_FILE_BYTES = 32 * 1024 * 1024
TRUE_WORDS = ("true", "1", "yes")
FALSE_WORDS = ("false", "0", "no", "")


def _flag(value, name):
    if isinstance(value, bool):
        return value
    if value is None:
        return False
    if isinstance(value, str) and value.strip().lower() in TRUE_WORDS + FALSE_WORDS:
        return value.strip().lower() in TRUE_WORDS
    raise PluginError(f"`{name}` must be true or false, got `{value}`", kind="invalid_config")


def _read_image(image):
    """Bytes of the image file value, refusing one larger than MAX_FILE_BYTES before it is read."""
    path = image.get("path")
    try:
        if isinstance(path, str) and os.path.getsize(path) > MAX_FILE_BYTES:
            raise PluginError(f"the image is larger than {MAX_FILE_BYTES // (1024 * 1024)} MiB", kind="invalid_input")
        encoded = image.get("data_base64")
        if not isinstance(path, str) and isinstance(encoded, str) and len(encoded) > MAX_FILE_BYTES * 4 // 3 + 4:
            raise PluginError(f"the image is larger than {MAX_FILE_BYTES // (1024 * 1024)} MiB", kind="invalid_input")
        data = read_file(image)
    except OSError as error:
        raise PluginError(f"the image file could not be read: {error.strerror or error}", kind="invalid_input") from None
    if len(data) > MAX_FILE_BYTES:
        raise PluginError(f"the image is larger than {MAX_FILE_BYTES // (1024 * 1024)} MiB", kind="invalid_input")
    return data


def _options(config):
    model = str(config.get("model") or matting.DEFAULT_MODEL).strip()
    if model not in matting.MODELS:
        raise PluginError(f"unknown model `{model}` (use {', '.join(matting.MODELS)})", kind="invalid_config")
    output = str(config.get("output") or "cutout").strip()
    if output not in OUTPUTS:
        raise PluginError(f"`output` must be one of {', '.join(OUTPUTS)}, got `{output}`", kind="invalid_config")
    background = config.get("background")
    background = str(background).strip() if background not in (None, "") else None
    if background is not None and output == "mask":
        raise PluginError("`background` only applies to `output: cutout`", kind="invalid_config")
    crop = _flag(config.get("crop", False), "crop")
    padding = config.get("padding", 0)
    try:
        if isinstance(padding, bool) or (isinstance(padding, float) and not padding.is_integer()):
            raise ValueError(padding)
        padding = int(padding) if padding not in (None, "") else 0
    except (TypeError, ValueError):
        raise PluginError(f"`padding` must be a whole number of pixels, got `{padding}`", kind="invalid_config") from None
    if not 0 <= padding <= MAX_PADDING:
        raise PluginError(f"`padding` must be between 0 and {MAX_PADDING}", kind="invalid_config")
    try:
        color = matting.parse_color(background) if background else None
    except matting.MattingError as error:
        raise PluginError(error.message, kind=error.kind) from None
    return matting.Options(model=model, output=output, background=color, crop=crop, padding=padding)


def _output_name(source_name, options):
    stem = os.path.splitext(os.path.basename(str(source_name or "image")))[0] or "image"
    suffix = "mask" if options.output == "mask" else "cutout"
    return f"{stem}-{suffix}.png"


@plugin.node("image-matting.remove_background")
async def remove_background(ctx, req):
    image = req.config.get("image")
    if isinstance(image, list):
        if len(image) != 1:
            raise PluginError(f"`image` must be one file, got a list of {len(image)}", kind="invalid_input")
        image = image[0]
    if not isinstance(image, dict) or image.get("$file") is not True:
        raise PluginError("`image` must be a file value, e.g. \"{{#start.photo#}}\"", kind="invalid_input")
    options = _options(req.config)
    data = _read_image(image)
    await ctx.progress("matting", {"model": options.model})
    try:
        result = await asyncio.to_thread(matting.remove_background, data, options)
    except matting.MattingError as error:
        raise PluginError(error.message, kind=error.kind, retryable=error.retryable) from None
    name = _output_name(image.get("name"), options)
    if req.output_dir:
        path = req.output_path(name)
        with open(path, "wb") as handle:
            handle.write(result.png)
        returned = file_out(path, name=name, mime="image/png")
    else:
        returned = file_out(data=result.png, name=name, mime="image/png")
    return {
        "outputs": {
            "image": returned,
            "width": result.width,
            "height": result.height,
            "coverage": result.coverage,
            "model": options.model,
        }
    }


if __name__ == "__main__":
    plugin.run()
