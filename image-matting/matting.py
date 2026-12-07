"""Background removal with salient object segmentation models (U^2-Net, IS-Net) on ONNX Runtime.

The models are the ones rembg publishes. Each is downloaded once, from a pinned URL, and used only when its
SHA-256 matches the pinned value. Nothing here talks to the graphrt protocol: plugin.py does that.
"""

from __future__ import annotations

import hashlib
import io
import os
import tempfile
import threading
import urllib.request
from dataclasses import dataclass
from typing import Any, Callable, Dict, Optional, Tuple

MODEL_DIR_ENV = "IMAGE_MATTING_MODEL_DIR"
OFFLINE_ENV = "IMAGE_MATTING_OFFLINE"
THREADS_ENV = "IMAGE_MATTING_THREADS"
DEFAULT_MODEL = "isnet-general-use"
DOWNLOAD_TIMEOUT_SECONDS = 120
# Largest image the plugin decodes, in pixels (a 8000 x 8000 photo). graphrt sends images already downscaled.
MAX_INPUT_PIXELS = 64_000_000


class MattingError(Exception):
    """A failure the node reports; ``kind`` becomes the node error type."""

    def __init__(self, message: str, kind: str = "matting_error", retryable: bool = False) -> None:
        super().__init__(message)
        self.message = message
        self.kind = kind
        self.retryable = retryable


@dataclass(frozen=True)
class Model:
    """A segmentation model: where it comes from and how it reads an image."""

    name: str
    url: str
    sha256: str
    size_bytes: int
    input_size: int
    mean: Tuple[float, float, float]
    std: Tuple[float, float, float]
    description: str


_RELEASE = "https://github.com/danielgatis/rembg/releases/download/v0.0.0"

MODELS: Dict[str, Model] = {
    model.name: model
    for model in (
        Model(
            name="isnet-general-use",
            url=f"{_RELEASE}/isnet-general-use.onnx",
            sha256="60920e99c45464f2ba57bee2ad08c919a52bbf852739e96947fbb4358c0d964a",
            size_bytes=178_648_008,
            input_size=1024,
            mean=(0.5, 0.5, 0.5),
            std=(1.0, 1.0, 1.0),
            description="IS-Net general use: the sharpest edges, 170 MiB",
        ),
        Model(
            name="silueta",
            url=f"{_RELEASE}/silueta.onnx",
            sha256="75da6c8d2f8096ec743d071951be73b4a8bc7b3e51d9a6625d63644f90ffeedb",
            size_bytes=44_173_029,
            input_size=320,
            mean=(0.485, 0.456, 0.406),
            std=(0.229, 0.224, 0.225),
            description="U^2-Net pruned to 42 MiB, close to the full model",
        ),
        Model(
            name="u2netp",
            url=f"{_RELEASE}/u2netp.onnx",
            sha256="309c8469258dda742793dce0ebea8e6dd393174f89934733ecc8b14c76f4ddd8",
            size_bytes=4_574_861,
            input_size=320,
            mean=(0.485, 0.456, 0.406),
            std=(0.229, 0.224, 0.225),
            description="U^2-Net small: 4.4 MiB and fast, softer edges",
        ),
    )
}


def model_dir() -> str:
    """Where model files are kept: ``$IMAGE_MATTING_MODEL_DIR``, else ``~/.graphrt/models/image-matting``."""
    configured = os.environ.get(MODEL_DIR_ENV, "").strip()
    if configured:
        return os.path.abspath(os.path.expanduser(configured))
    return os.path.join(os.path.expanduser("~"), ".graphrt", "models", "image-matting")


def _sha256_of(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


Fetch = Callable[[str, Any, int], None]


def _fetch(url: str, out: Any, limit: int) -> None:
    """Download ``url`` into the open file ``out``, at most ``limit`` bytes, https only (redirects included)."""

    class HttpsOnly(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):  # noqa: ANN001 - urllib signature
            if not newurl.lower().startswith("https://"):
                raise MattingError(f"model download redirected to a non-https URL: {newurl}", kind="model_download")
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    opener = urllib.request.build_opener(HttpsOnly())
    request = urllib.request.Request(url, headers={"User-Agent": "graphrt-image-matting"})
    with opener.open(request, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
        received = 0
        while True:
            block = response.read(1 << 20)
            if not block:
                break
            received += len(block)
            if received > limit:
                raise MattingError(f"model download is larger than the expected {limit} bytes", kind="model_download")
            out.write(block)


_download_lock = threading.Lock()


def ensure_model(model: Model, fetch: Fetch = _fetch) -> str:
    """Path of the verified model file, downloading it first when it is missing.

    A file whose SHA-256 differs from the pin is never used: a downloaded one is discarded, a cached one replaced.
    """
    directory = model_dir()
    path = os.path.join(directory, f"{model.name}.onnx")
    with _download_lock:
        if os.path.isfile(path) and _sha256_of(path) == model.sha256:
            return path
        if os.environ.get(OFFLINE_ENV, "").strip() == "1":
            raise MattingError(
                f"model `{model.name}` is not in {directory} and {OFFLINE_ENV}=1 forbids downloading it "
                f"(get {model.url}, sha256 {model.sha256})",
                kind="model_missing",
            )
        if not model.url.startswith("https://"):
            raise MattingError(f"model `{model.name}` has no https URL", kind="model_download")
        os.makedirs(directory, mode=0o700, exist_ok=True)
        handle, partial = tempfile.mkstemp(prefix=f".{model.name}-", suffix=".part", dir=directory)
        try:
            with os.fdopen(handle, "wb") as out:
                try:
                    fetch(model.url, out, model.size_bytes)
                except MattingError:
                    raise
                except Exception as error:  # noqa: BLE001 - network errors of every kind become one retryable error
                    raise MattingError(f"downloading model `{model.name}` failed: {error}", kind="model_download",
                                       retryable=True) from None
            found = _sha256_of(partial)
            if found != model.sha256:
                raise MattingError(
                    f"model `{model.name}` from {model.url} has sha256 {found}, expected {model.sha256}: refused",
                    kind="model_checksum",
                )
            os.replace(partial, path)
            partial = ""
            return path
        finally:
            if partial and os.path.exists(partial):
                os.remove(partial)


_sessions: Dict[str, Any] = {}
_sessions_lock = threading.Lock()


def _session(model: Model) -> Any:
    """One ONNX Runtime session per model, created on first use and kept for the life of the process."""
    with _sessions_lock:
        session = _sessions.get(model.name)
        if session is not None:
            return session
        import onnxruntime  # noqa: PLC0415 - heavy import, only when a node runs

        options = onnxruntime.SessionOptions()
        threads = os.environ.get(THREADS_ENV, "").strip()
        if threads:
            if not threads.isdigit() or int(threads) < 1:
                raise MattingError(f"{THREADS_ENV} must be a positive integer, got `{threads}`", kind="invalid_config")
            options.intra_op_num_threads = int(threads)
        session = onnxruntime.InferenceSession(ensure_model(model), sess_options=options,
                                               providers=["CPUExecutionProvider"])
        _sessions[model.name] = session
        return session


def parse_color(text: str) -> Tuple[int, int, int]:
    """``#rrggbb`` or ``#rgb`` to an RGB tuple."""
    value = text.strip().lstrip("#")
    if len(value) == 3:
        value = "".join(c * 2 for c in value)
    if len(value) != 6 or any(c not in "0123456789abcdefABCDEF" for c in value):
        raise MattingError(f"background `{text}` is not a color like #ffffff", kind="invalid_config")
    return int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16)


@dataclass(frozen=True)
class Options:
    model: str = DEFAULT_MODEL
    output: str = "cutout"
    background: Optional[Tuple[int, int, int]] = None
    crop: bool = False
    padding: int = 0


@dataclass(frozen=True)
class Result:
    png: bytes
    width: int
    height: int
    coverage: float


def predict_mask(image: Any, model: Model, session: Any) -> Any:
    """The foreground mask of an RGB PIL image as an ``L`` image of the same size."""
    import numpy as np  # noqa: PLC0415
    from PIL import Image  # noqa: PLC0415

    size = (model.input_size, model.input_size)
    resized = np.asarray(image.resize(size, Image.Resampling.LANCZOS), dtype=np.float32)
    resized = resized / max(float(resized.max()), 1e-6)
    tensor = (resized - np.asarray(model.mean, dtype=np.float32)) / np.asarray(model.std, dtype=np.float32)
    tensor = tensor.transpose((2, 0, 1))[np.newaxis, ...].astype(np.float32)
    input_name = session.get_inputs()[0].name
    prediction = session.run(None, {input_name: tensor})[0][:, 0, :, :]
    low, high = float(prediction.min()), float(prediction.max())
    normalized = (prediction - low) / max(high - low, 1e-6)
    mask = Image.fromarray((np.squeeze(normalized) * 255).astype(np.uint8), mode="L")
    return mask.resize(image.size, Image.Resampling.LANCZOS)


def remove_background(data: bytes, options: Options, session_for: Optional[Callable[[Model], Any]] = None) -> Result:
    """Cut the main object out of an image: a transparent PNG, the object on a solid background, or its mask.

    ``session_for`` gives the inference session of a model (default: the cached ONNX Runtime session).
    """
    from PIL import Image, ImageOps  # noqa: PLC0415

    model = MODELS.get(options.model)
    if model is None:
        raise MattingError(f"unknown model `{options.model}` (use {', '.join(MODELS)})", kind="invalid_config")
    Image.MAX_IMAGE_PIXELS = MAX_INPUT_PIXELS
    try:
        image = Image.open(io.BytesIO(data))
        # Pillow only warns up to twice MAX_IMAGE_PIXELS: refuse over the cap before decoding anything.
        if image.width * image.height > MAX_INPUT_PIXELS:
            raise MattingError(
                f"the image is {image.width} x {image.height} pixels, more than the {MAX_INPUT_PIXELS // 1_000_000} "
                "megapixels this plugin decodes", kind="invalid_input")
        image.load()
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise MattingError(f"not an image this plugin can read: {error}", kind="invalid_input") from None
    image = ImageOps.exif_transpose(image).convert("RGB")
    try:
        mask = predict_mask(image, model, (session_for or _session)(model))
    except MattingError:
        raise
    except Exception as error:  # noqa: BLE001 - onnxruntime raises many types; the node reports one clear error
        raise MattingError(f"the model `{model.name}` could not process this image: {error}", kind="model_failure") from None
    if options.output == "mask":
        out = mask
    else:
        out = image.convert("RGBA")
        out.putalpha(mask)
        if options.background is not None:
            canvas = Image.new("RGBA", out.size, options.background + (255,))
            out = Image.alpha_composite(canvas, out).convert("RGB")
    box = mask.point(lambda value: 255 if value > 127 else 0).getbbox()
    if options.crop and box is not None:
        left, top, right, bottom = box
        pad = options.padding
        box = (max(left - pad, 0), max(top - pad, 0), min(right + pad, image.width), min(bottom + pad, image.height))
        out = out.crop(box)
    histogram = mask.histogram()
    coverage = sum(histogram[128:]) / max(image.width * image.height, 1)
    buffer = io.BytesIO()
    out.save(buffer, format="PNG", optimize=True)
    return Result(png=buffer.getvalue(), width=out.width, height=out.height, coverage=round(coverage, 4))
