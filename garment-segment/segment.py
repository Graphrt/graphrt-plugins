"""Garment segmentation: one cutout per garment category of the person in a photo.

Two open models on ONNX Runtime, both Apache-2.0:

1. OWLv2 (open vocabulary detection) finds boxes for text prompts per category ("a hijab", "a shirt", ...)
   and for "a person", which picks the main subject of the photo.
2. SlimSAM (a pruned Segment Anything) turns each box into a pixel mask.

Masks of one category are merged, a pixel claimed by two categories goes to the smaller mask (a hijab over a
tunic, a bag over trousers), and each category becomes one transparent PNG.

Every model file is downloaded once from a pinned https URL and used only when its SHA-256 matches the pin.
Nothing here talks to the graphrt protocol: plugin.py does that.
"""

from __future__ import annotations

import hashlib
import io
import os
import tempfile
import threading
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple

from clip_tokenizer import ClipTokenizer

MODEL_DIR_ENV = "GARMENT_SEGMENT_MODEL_DIR"
OFFLINE_ENV = "GARMENT_SEGMENT_OFFLINE"
THREADS_ENV = "GARMENT_SEGMENT_THREADS"
DOWNLOAD_TIMEOUT_SECONDS = 300
# Largest image the plugin decodes, in pixels (a 8000 x 8000 photo). graphrt sends images already downscaled.
MAX_INPUT_PIXELS = 64_000_000
# OWLv2 text encoder: 16 tokens per prompt, start and end tokens included.
MAX_PROMPT_TOKENS = 16
MAX_PROMPTS_PER_CATEGORY = 8
MAX_PROMPT_CHARS = 80
OWL_SIZE = 960
OWL_MEAN = (0.48145466, 0.4578275, 0.40821073)
OWL_STD = (0.26862954, 0.26130258, 0.27577711)
SAM_SIZE = 1024
SAM_MEAN = (0.485, 0.456, 0.406)
SAM_STD = (0.229, 0.224, 0.225)
PERSON_PROMPTS = ("a person",)
# The face is never part of a garment: the ellipse of its box is taken out of every cutout (a face inside a hijab).
# One region per image: the best scoring one inside the subject. OWLv2 scores faces low (0.1 is typical).
EXCLUDE_PROMPTS = ("a human face",)
EXCLUDE_MIN_SCORE = 0.05
# Two categories whose masks overlap more than this (IoU) found the same garment: the higher score keeps it.
SAME_MASK_IOU = 0.8
# A detection is kept when at least this share of its box lies inside the main subject.
INSIDE_SUBJECT = 0.7
# Two detections whose boxes overlap more than this (IoU) are the same object: the higher score wins.
SAME_OBJECT_IOU = 0.6
# Pixels a person mask is grown by before garments are clipped to it.
PERSON_MASK_GROW = 7
# A part of a garment mask smaller than this share of its largest part is a stray bit and is dropped
# (found on a grid of at most SPECK_GRID cells per side).
SPECK_SHARE = 0.08
SPECK_GRID = 256


class SegmentError(Exception):
    """A failure the node reports; ``kind`` becomes the node error type."""

    def __init__(self, message: str, kind: str = "segment_error", retryable: bool = False) -> None:
        super().__init__(message)
        self.message = message
        self.kind = kind
        self.retryable = retryable


@dataclass(frozen=True)
class Asset:
    """A pinned model file."""

    name: str
    url: str
    sha256: str
    size_bytes: int


_OWL = "https://huggingface.co/Xenova/owlv2-base-patch16-ensemble/resolve/3e255bc9bf304b3358a8c1945c0a9514eefe7f10"
_SAM = "https://huggingface.co/Xenova/slimsam-77-uniform/resolve/5850ab45f587c112167512ffef949107115e26a0"

ASSETS: Dict[str, Asset] = {
    asset.name: asset
    for asset in (
        Asset("owlv2-base-patch16-ensemble.onnx", f"{_OWL}/onnx/model.onnx",
              "a58f0efe148481660a0b1e4843b59cf7af52c8d2965afb6abc98a252c63552d2", 614_400_346),
        Asset("owlv2-tokenizer.json", f"{_OWL}/tokenizer.json",
              "bbce3185c27ac4daf41ea2dfc864785bdcd1a42815e7646324af20edd671a578", 2_224_254),
        Asset("slimsam-77-uniform-encoder.onnx", f"{_SAM}/onnx/vision_encoder.onnx",
              "9f8433273a6750b587779baa0cf5508111001bf7e7acfcf585d370139fd366d0", 23_276_014),
        Asset("slimsam-77-uniform-decoder.onnx", f"{_SAM}/onnx/prompt_encoder_mask_decoder.onnx",
              "f4514391764fbd56e08e119060d874ecd7d52994bfb1968af159e12d4943b5bb", 16_557_892),
    )
}

# The int8 export of the same repo was tried and dropped: on 24 outfit photos it missed about a third of the
# garments the full model finds.
DETECTOR = "owlv2-base-patch16-ensemble.onnx"
TOKENIZER = "owlv2-tokenizer.json"
SAM_ENCODER = "slimsam-77-uniform-encoder.onnx"
SAM_DECODER = "slimsam-77-uniform-decoder.onnx"


@dataclass(frozen=True)
class Category:
    """A garment category: the prompts that find it, and whether it is worn (clipped to the person)."""

    name: str
    prompts: Tuple[str, ...]
    worn: bool = True


DEFAULT_CATEGORIES: Tuple[Category, ...] = (
    Category("hijab", ("a hijab", "a headscarf covering the hair", "a jilbab")),
    Category("hat", ("a hat", "a cap", "a peci")),
    Category("top", ("a shirt", "a blouse", "a t-shirt", "a top", "a polo shirt", "a tunic")),
    Category("outerwear", ("a jacket", "a blazer", "a coat", "a cardigan", "a hoodie")),
    Category("dress", ("a dress", "a gown")),
    Category("bottom", ("trousers", "a skirt", "jeans", "shorts", "pants")),
    Category("shoes", ("a shoe", "sneakers", "sandals", "high heels")),
    Category("bag", ("a handbag", "a backpack", "a tote bag", "a clutch"), worn=False),
)
CATEGORY_NAMES = tuple(category.name for category in DEFAULT_CATEGORIES)
# Pairs that cannot both be the same garment: when their boxes overlap, only the higher score is kept.
CONFLICTS: Tuple[Tuple[str, str], ...] = (("dress", "bottom"), ("dress", "top"))


@dataclass(frozen=True)
class Options:
    categories: Tuple[Category, ...] = DEFAULT_CATEGORIES
    min_score: float = 0.2
    min_area: float = 0.002
    padding: int = 8
    background: Optional[Tuple[int, int, int]] = None


@dataclass
class Item:
    """One category found in the image."""

    category: str
    score: float
    bbox: Tuple[int, int, int, int]
    area: float
    png: bytes = b""
    width: int = 0
    height: int = 0


@dataclass
class Result:
    items: List[Item] = field(default_factory=list)
    width: int = 0
    height: int = 0
    subject_bbox: Optional[Tuple[int, int, int, int]] = None


# ---------------------------------------------------------------------------------------------------------------
# Model files


def model_dir() -> str:
    """Where model files are kept: ``$GARMENT_SEGMENT_MODEL_DIR``, else ``~/.graphrt/models/garment-segment``."""
    configured = os.environ.get(MODEL_DIR_ENV, "").strip()
    if configured:
        return os.path.abspath(os.path.expanduser(configured))
    return os.path.join(os.path.expanduser("~"), ".graphrt", "models", "garment-segment")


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
                raise SegmentError(f"model download redirected to a non-https URL: {newurl}", kind="model_download")
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    opener = urllib.request.build_opener(HttpsOnly())
    request = urllib.request.Request(url, headers={"User-Agent": "graphrt-garment-segment"})
    with opener.open(request, timeout=DOWNLOAD_TIMEOUT_SECONDS) as response:
        received = 0
        while True:
            block = response.read(1 << 20)
            if not block:
                break
            received += len(block)
            if received > limit:
                raise SegmentError(f"model download is larger than the expected {limit} bytes", kind="model_download")
            out.write(block)


_download_lock = threading.Lock()


def ensure_asset(asset: Asset, fetch: Fetch = _fetch) -> str:
    """Path of the verified model file, downloading it first when it is missing.

    A file whose SHA-256 differs from the pin is never used: a downloaded one is discarded, a cached one replaced.
    """
    directory = model_dir()
    path = os.path.join(directory, asset.name)
    with _download_lock:
        if os.path.isfile(path) and _sha256_of(path) == asset.sha256:
            return path
        if os.environ.get(OFFLINE_ENV, "").strip() == "1":
            raise SegmentError(
                f"model file `{asset.name}` is not in {directory} and {OFFLINE_ENV}=1 forbids downloading it "
                f"(get {asset.url}, sha256 {asset.sha256})",
                kind="model_missing",
            )
        if not asset.url.startswith("https://"):
            raise SegmentError(f"model file `{asset.name}` has no https URL", kind="model_download")
        os.makedirs(directory, mode=0o700, exist_ok=True)
        handle, partial = tempfile.mkstemp(prefix=f".{asset.name}-", suffix=".part", dir=directory)
        try:
            with os.fdopen(handle, "wb") as out:
                try:
                    fetch(asset.url, out, asset.size_bytes)
                except SegmentError:
                    raise
                except Exception as error:  # noqa: BLE001 - network errors of every kind become one retryable error
                    raise SegmentError(f"downloading model file `{asset.name}` failed: {error}",
                                       kind="model_download", retryable=True) from None
            found = _sha256_of(partial)
            if found != asset.sha256:
                raise SegmentError(
                    f"model file `{asset.name}` from {asset.url} has sha256 {found}, expected {asset.sha256}: refused",
                    kind="model_checksum",
                )
            os.replace(partial, path)
            partial = ""
            return path
        finally:
            if partial and os.path.exists(partial):
                os.remove(partial)


class Models:
    """The ONNX Runtime sessions and the tokenizer, created on first use and kept for the life of the process."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._cache: Dict[str, Any] = {}

    def _get(self, key: str, create: Callable[[], Any]) -> Any:
        with self._lock:
            value = self._cache.get(key)
            if value is None:
                value = create()
                self._cache[key] = value
            return value

    @staticmethod
    def _session(name: str) -> Any:
        import onnxruntime  # noqa: PLC0415 - heavy import, only when a node runs

        options = onnxruntime.SessionOptions()
        threads = os.environ.get(THREADS_ENV, "").strip()
        if threads:
            if not threads.isdigit() or int(threads) < 1:
                raise SegmentError(f"{THREADS_ENV} must be a positive integer, got `{threads}`", kind="invalid_config")
            options.intra_op_num_threads = int(threads)
        return onnxruntime.InferenceSession(ensure_asset(ASSETS[name]), sess_options=options,
                                            providers=["CPUExecutionProvider"])

    def detector(self) -> Any:
        return self._get(DETECTOR, lambda: self._session(DETECTOR))

    def sam_encoder(self) -> Any:
        return self._get(SAM_ENCODER, lambda: self._session(SAM_ENCODER))

    def sam_decoder(self) -> Any:
        return self._get(SAM_DECODER, lambda: self._session(SAM_DECODER))

    def tokenize(self, prompts: Sequence[str]) -> List[List[int]]:
        def create() -> Any:
            path = ensure_asset(ASSETS[TOKENIZER])
            try:
                return ClipTokenizer.from_file(path)
            except (OSError, ValueError, KeyError, TypeError) as error:
                raise SegmentError(f"tokenizer {path} cannot be read: {error}", kind="model_invalid") from None

        tokenizer = self._get(TOKENIZER, create)
        return [tokenizer.encode(prompt) for prompt in prompts]


_models = Models()


# ---------------------------------------------------------------------------------------------------------------
# Options


def parse_color(text: str) -> Tuple[int, int, int]:
    """``#rrggbb`` or ``#rgb`` to an RGB tuple."""
    value = text.strip().lstrip("#")
    if len(value) == 3:
        value = "".join(c * 2 for c in value)
    if len(value) != 6 or any(c not in "0123456789abcdefABCDEF" for c in value):
        raise SegmentError(f"background `{text}` is not a color like #ffffff", kind="invalid_config")
    return int(value[0:2], 16), int(value[2:4], 16), int(value[4:6], 16)


def _valid_name(name: str) -> bool:
    return 0 < len(name) <= 40 and all(c.isascii() and (c.isalnum() or c in "_-") for c in name)


def build_categories(names: Optional[Sequence[str]], prompts: Optional[Dict[str, Any]]) -> Tuple[Category, ...]:
    """The categories to look for.

    ``names`` picks default categories (all of them when empty). ``prompts`` maps a category name to its prompts:
    a default category gets these prompts instead of its own, a new name becomes a new (worn) category.
    """
    defaults = {category.name: category for category in DEFAULT_CATEGORIES}
    custom: Dict[str, Tuple[str, ...]] = {}
    for name, values in (prompts or {}).items():
        if not _valid_name(name):
            raise SegmentError(f"category name `{name}` must be 1 to 40 letters, digits, `_` or `-`",
                               kind="invalid_config")
        if isinstance(values, str):
            values = [values]
        if not isinstance(values, list) or not values or not all(isinstance(v, str) and v.strip() for v in values):
            raise SegmentError(f"`prompts.{name}` must be a non empty list of texts", kind="invalid_config")
        if len(values) > MAX_PROMPTS_PER_CATEGORY:
            raise SegmentError(f"`prompts.{name}` has more than {MAX_PROMPTS_PER_CATEGORY} prompts",
                               kind="invalid_config")
        if any(len(v) > MAX_PROMPT_CHARS for v in values):
            raise SegmentError(f"a prompt of `prompts.{name}` is longer than {MAX_PROMPT_CHARS} characters",
                               kind="invalid_config")
        custom[name] = tuple(v.strip() for v in values)
    selected = list(names) if names else [category.name for category in DEFAULT_CATEGORIES]
    for name in custom:
        if name not in defaults and name not in selected:
            selected.append(name)
    categories = []
    for name in selected:
        if name in defaults:
            base = defaults[name]
            categories.append(Category(name, custom.get(name, base.prompts), base.worn))
        elif name in custom:
            categories.append(Category(name, custom[name]))
        else:
            raise SegmentError(
                f"unknown category `{name}` (use {', '.join(CATEGORY_NAMES)}, or give its prompts in `prompts`)",
                kind="invalid_config",
            )
    if len(set(c.name for c in categories)) != len(categories):
        raise SegmentError("a category is listed twice", kind="invalid_config")
    if len(categories) > 16:
        raise SegmentError("at most 16 categories (one file each)", kind="invalid_config")
    return tuple(categories)


# ---------------------------------------------------------------------------------------------------------------
# Geometry helpers (boxes are x0, y0, x1, y1 in image pixels)


def box_area(box: Sequence[float]) -> float:
    return max(0.0, box[2] - box[0]) * max(0.0, box[3] - box[1])


def intersection(a: Sequence[float], b: Sequence[float]) -> float:
    return box_area((max(a[0], b[0]), max(a[1], b[1]), min(a[2], b[2]), min(a[3], b[3])))


def iou(a: Sequence[float], b: Sequence[float]) -> float:
    shared = intersection(a, b)
    union = box_area(a) + box_area(b) - shared
    return shared / union if union > 0 else 0.0


def inside_share(box: Sequence[float], region: Sequence[float]) -> float:
    """Share of ``box`` that lies inside ``region``."""
    area = box_area(box)
    return intersection(box, region) / area if area > 0 else 0.0


@dataclass
class Detection:
    category: str
    score: float
    box: Tuple[float, float, float, float]


def pick_subject(person_scores: Any, boxes: Any, top: int = 8) -> Optional[Tuple[float, float, float, float]]:
    """The main person: of the best ``top`` person boxes, the one with the highest score x sqrt(area).

    A large person in front wins over a sharper but small person in the background. None when nothing looks
    like a person (a flat lay or a product photo): then the whole image is the subject.
    """
    import numpy as np  # noqa: PLC0415

    if len(person_scores) == 0 or float(np.max(person_scores)) < 0.05:
        return None
    best = np.argsort(-person_scores)[:top]
    chosen = max(best, key=lambda i: float(person_scores[i]) * box_area(boxes[i]) ** 0.5)
    return tuple(float(v) for v in boxes[chosen])


def best_inside(scores: Any, boxes: Any, region: Sequence[float],
                min_score: float) -> Optional[Tuple[float, float, float, float]]:
    """The best scoring box inside ``region`` with at least ``min_score``, or None."""
    best: Optional[Tuple[float, float, float, float]] = None
    best_score = min_score
    for index in range(len(boxes)):
        score = float(scores[index])
        box = tuple(float(v) for v in boxes[index])
        if score >= best_score and inside_share(box, region) >= INSIDE_SUBJECT:
            best, best_score = box, score
    return best


def select_detections(candidates: List[Detection], subject: Tuple[float, float, float, float],
                      min_score: float) -> List[Detection]:
    """Detections of the subject: above ``min_score``, inside the subject, one per object, no conflicting pair."""
    kept: List[Detection] = []
    for detection in sorted(candidates, key=lambda d: -d.score):
        if detection.score < min_score or inside_share(detection.box, subject) < INSIDE_SUBJECT:
            continue
        if any(iou(detection.box, other.box) > SAME_OBJECT_IOU for other in kept):
            continue
        kept.append(detection)
    for first, second in CONFLICTS:
        a = [d for d in kept if d.category == first]
        b = [d for d in kept if d.category == second]
        if not a or not b:
            continue
        best_a, best_b = max(a, key=lambda d: d.score), max(b, key=lambda d: d.score)
        overlap = intersection(best_a.box, best_b.box) / max(min(box_area(best_a.box), box_area(best_b.box)), 1.0)
        if overlap > 0.5:
            loser = second if best_a.score >= best_b.score else first
            kept = [d for d in kept if d.category != loser]
    return kept


def grow_subject(person: Tuple[float, float, float, float], detections: List[Detection],
                 min_score: float) -> Tuple[float, float, float, float]:
    """The person box grown by confident garment boxes that touch it (a hijab above a person box cut at the
    shoulders, shoes below it)."""
    x0, y0, x1, y1 = person
    for detection in detections:
        if detection.score >= max(min_score, 0.3) and inside_share(detection.box, person) > 0.3:
            x0, y0 = min(x0, detection.box[0]), min(y0, detection.box[1])
            x1, y1 = max(x1, detection.box[2]), max(y1, detection.box[3])
    return x0, y0, x1, y1


# ---------------------------------------------------------------------------------------------------------------
# Models at work


@dataclass
class Detected:
    """OWLv2 output for one image: scores per box and category, per box person and excluded (skin) scores."""

    per_category: Any
    person: Any
    exclude: Any
    boxes: Any


def _detect(image: Any, categories: Sequence[Category], models: Models) -> Detected:
    """OWLv2 on ``image`` with every prompt of every category, the person prompts and the excluded prompts."""
    import numpy as np  # noqa: PLC0415
    from PIL import Image  # noqa: PLC0415

    prompts: List[str] = []
    owners: List[int] = []
    for index, category in enumerate(categories):
        prompts.extend(category.prompts)
        owners.extend([index] * len(category.prompts))
    prompts.extend(PERSON_PROMPTS)
    owners.extend([-1] * len(PERSON_PROMPTS))
    prompts.extend(EXCLUDE_PROMPTS)
    owners.extend([-2] * len(EXCLUDE_PROMPTS))
    tokens = models.tokenize(prompts)
    input_ids = np.zeros((len(prompts), MAX_PROMPT_TOKENS), dtype=np.int64)
    attention = np.zeros_like(input_ids)
    for row, ids in enumerate(tokens):
        ids = ids[:MAX_PROMPT_TOKENS]
        input_ids[row, :len(ids)] = ids
        attention[row, :len(ids)] = 1

    width, height = image.size
    side = max(width, height)
    square = Image.new("RGB", (side, side), (128, 128, 128))
    square.paste(image, (0, 0))
    pixels = np.asarray(square.resize((OWL_SIZE, OWL_SIZE), Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
    pixels = (pixels - np.asarray(OWL_MEAN, dtype=np.float32)) / np.asarray(OWL_STD, dtype=np.float32)
    tensor = pixels.transpose((2, 0, 1))[np.newaxis, ...].astype(np.float32)
    session = models.detector()
    logits, pred_boxes = session.run(["logits", "pred_boxes"], {
        "input_ids": input_ids, "pixel_values": tensor, "attention_mask": attention,
    })
    probs = 1.0 / (1.0 + np.exp(-logits[0]))
    centers = pred_boxes[0] * side
    boxes = np.stack([
        centers[:, 0] - centers[:, 2] / 2, centers[:, 1] - centers[:, 3] / 2,
        centers[:, 0] + centers[:, 2] / 2, centers[:, 1] + centers[:, 3] / 2,
    ], axis=1).clip(0, [width, height, width, height])
    owners_array = np.asarray(owners)
    per_category = np.stack([probs[:, owners_array == index].max(axis=1) for index in range(len(categories))], axis=1)
    return Detected(per_category, probs[:, owners_array == -1].max(axis=1), probs[:, owners_array == -2].max(axis=1),
                    boxes)


class Segmenter:
    """SlimSAM for one image: the image is encoded once, then each box becomes a mask."""

    def __init__(self, image: Any, models: Models) -> None:
        import numpy as np  # noqa: PLC0415
        from PIL import Image  # noqa: PLC0415

        self.width, self.height = image.size
        self.scale = SAM_SIZE / max(self.width, self.height)
        self.resized = (round(self.width * self.scale), round(self.height * self.scale))
        pixels = np.asarray(image.resize(self.resized, Image.Resampling.BILINEAR), dtype=np.float32) / 255.0
        pixels = (pixels - np.asarray(SAM_MEAN, dtype=np.float32)) / np.asarray(SAM_STD, dtype=np.float32)
        padded = np.zeros((SAM_SIZE, SAM_SIZE, 3), dtype=np.float32)
        padded[:self.resized[1], :self.resized[0]] = pixels
        self.embeddings, self.positions = models.sam_encoder().run(None, {
            "pixel_values": padded.transpose((2, 0, 1))[np.newaxis, ...],
        })
        self.decoder = models.sam_decoder()

    def _masks(self, points: List[Tuple[float, float]], labels: List[int]) -> Tuple[Any, Any]:
        import numpy as np  # noqa: PLC0415

        scaled = np.asarray(points, dtype=np.float32) * self.scale
        scores, masks = self.decoder.run(None, {
            "input_points": scaled[np.newaxis, np.newaxis, ...],
            "input_labels": np.asarray(labels, dtype=np.int64)[np.newaxis, np.newaxis, ...],
            "image_embeddings": self.embeddings,
            "image_positional_embeddings": self.positions,
        })
        return scores[0, 0], masks[0, 0]

    def _full_size(self, low: Any) -> Any:
        import numpy as np  # noqa: PLC0415
        from PIL import Image  # noqa: PLC0415

        mask = Image.fromarray(low.astype(np.float32), mode="F").resize((SAM_SIZE, SAM_SIZE), Image.Resampling.BILINEAR)
        mask = mask.crop((0, 0, self.resized[0], self.resized[1])).resize((self.width, self.height),
                                                                         Image.Resampling.BILINEAR)
        return np.asarray(mask) > 0

    def mask(self, box: Sequence[float]) -> Any:
        """The mask of the object in ``box``, full size.

        SlimSAM gets the box corners with a point at its center, then with a point near the top of the box (the
        center of trousers is the gap between the legs), and for wide boxes also with points left and right of
        the center (an open jacket has a shirt in the middle). Of all the masks it returns, the one kept has the
        best predicted quality x share inside the box x fit of its bounds to the box x sqrt(share of the box it
        fills): a mask that covers little of its box (the straps of a backpack, a collar) is a poor answer.
        Masks are compared at the decoder's resolution, only the winner is scaled up.
        """
        import numpy as np  # noqa: PLC0415

        x0, y0, x1, y1 = box
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        corners = [(x0, y0), (x1, y1)]
        prompts = [[(cx, cy)], [(cx, y0 + (y1 - y0) * 0.2)]]
        if (x1 - x0) > 0.5 * (y1 - y0):
            prompts.append([(x0 + (x1 - x0) * 0.2, cy), (x1 - (x1 - x0) * 0.2, cy)])

        best_low, best_score = None, -1.0
        for centers in prompts:
            scores, masks = self._masks(centers + corners, [1] * len(centers) + [2, 3])
            step = SAM_SIZE / masks.shape[-1] / self.scale  # image pixels per decoder pixel
            rows, cols = int(np.ceil(self.height / step)), int(np.ceil(self.width / step))
            low_box = tuple(v / step for v in box)
            inside = np.zeros((rows, cols), dtype=bool)
            inside[max(0, int(low_box[1]) - 2):int(np.ceil(low_box[3])) + 2,
                   max(0, int(low_box[0]) - 2):int(np.ceil(low_box[2])) + 2] = True
            for index in range(masks.shape[0]):
                mask = masks[index][:rows, :cols] > 0
                area = int(mask.sum())
                if area == 0:
                    continue
                ys, xs = np.nonzero(mask)
                bounds = (float(xs.min()), float(ys.min()), float(xs.max() + 1), float(ys.max() + 1))
                fill = min(1.0, area / max(box_area(low_box), 1.0))
                score = float(scores[index]) * float((mask & inside).sum()) / area * iou(bounds, low_box) * fill ** 0.5
                if score > best_score:
                    best_low, best_score = masks[index], score
        if best_low is None:
            return np.zeros((self.height, self.width), dtype=bool)
        grow = 8
        inside = np.zeros((self.height, self.width), dtype=bool)
        inside[max(0, int(y0) - grow):int(y1) + grow, max(0, int(x0) - grow):int(x1) + grow] = True
        return self._full_size(best_low) & inside


def ellipse_mask(box: Sequence[float], width: int, height: int, shrink: float = 0.9) -> Any:
    """An ellipse inside ``box`` (scaled by ``shrink`` around its center): a face. SlimSAM tends to return the
    whole head for a face box, hijab included, so the face is taken as the ellipse its box draws."""
    import numpy as np  # noqa: PLC0415

    cx, cy = (box[0] + box[2]) / 2, (box[1] + box[3]) / 2
    rx, ry = max((box[2] - box[0]) / 2 * shrink, 1.0), max((box[3] - box[1]) / 2 * shrink, 1.0)
    ys, xs = np.ogrid[0:height, 0:width]
    return ((xs - cx) / rx) ** 2 + ((ys - cy) / ry) ** 2 <= 1.0


def _dilate(mask: Any, pixels: int) -> Any:
    import numpy as np  # noqa: PLC0415
    from PIL import Image, ImageFilter  # noqa: PLC0415

    image = Image.fromarray(mask.astype(np.uint8) * 255, mode="L").filter(ImageFilter.MaxFilter(pixels * 2 + 1))
    return np.asarray(image) > 127


def mask_iou(a: Any, b: Any) -> float:
    union = int((a | b).sum())
    return int((a & b).sum()) / union if union else 0.0


def drop_duplicates(masks: Dict[str, Any], scores: Dict[str, float]) -> Dict[str, Any]:
    """Two categories with nearly the same mask found one garment (a backpack box around a polo shirt): only the
    higher score keeps it."""
    kept: Dict[str, Any] = {}
    for name in sorted(masks, key=lambda n: -scores[n]):
        if any(mask_iou(masks[name], other) > SAME_MASK_IOU for other in kept.values()):
            continue
        kept[name] = masks[name]
    return kept


def resolve_overlaps(masks: Dict[str, Any]) -> Dict[str, Any]:
    """Give each pixel to one category: the one with the smallest mask (the more specific garment)."""
    import numpy as np  # noqa: PLC0415

    taken = None
    resolved: Dict[str, Any] = {}
    for name in sorted(masks, key=lambda n: int(masks[n].sum())):
        mask = masks[name]
        if taken is None:
            taken = np.zeros_like(mask)
        resolved[name] = mask & ~taken
        taken |= resolved[name]
    return resolved


def drop_specks(mask: Any, share: float = SPECK_SHARE, grid: int = SPECK_GRID) -> Any:
    """Remove the parts of a mask that are small next to its largest part.

    Masks pick up stray bits (a dark corner of the floor in a shoe mask, a strip of a sleeve in a bag mask) that
    make the cutout's box far larger than the garment. Parts are found on a grid of at most ``grid`` cells per
    side (8-connected) and a part is kept when it covers at least ``share`` of the largest one (both shoes stay).
    """
    import numpy as np  # noqa: PLC0415
    from PIL import Image  # noqa: PLC0415

    height, width = mask.shape
    if not mask.any():
        return mask
    step = max(1, int(np.ceil(max(width, height) / grid)))
    rows, cols = int(np.ceil(height / step)), int(np.ceil(width / step))
    padded = np.zeros((rows * step, cols * step), dtype=bool)
    padded[:height, :width] = mask
    cells = padded.reshape(rows, step, cols, step).sum(axis=(1, 3))
    occupied = cells > 0
    labels = np.zeros((rows, cols), dtype=np.int32)
    sizes: List[int] = [0]
    for start_y, start_x in zip(*np.nonzero(occupied)):
        if labels[start_y, start_x]:
            continue
        label = len(sizes)
        labels[start_y, start_x] = label
        stack = [(int(start_y), int(start_x))]
        size = 0
        while stack:
            y, x = stack.pop()
            size += int(cells[y, x])
            for ny in (y - 1, y, y + 1):
                for nx in (x - 1, x, x + 1):
                    if 0 <= ny < rows and 0 <= nx < cols and occupied[ny, nx] and not labels[ny, nx]:
                        labels[ny, nx] = label
                        stack.append((ny, nx))
        sizes.append(size)
    largest = max(sizes)
    keep_labels = np.array([index > 0 and size >= share * largest for index, size in enumerate(sizes)])
    keep = keep_labels[labels]
    if keep[occupied].all():
        return mask
    keep_full = np.asarray(Image.fromarray(keep.astype(np.uint8) * 255, mode="L").resize(
        (cols * step, rows * step), Image.Resampling.NEAREST))[:height, :width] > 127
    return mask & keep_full


def _cutout(image: Any, mask: Any, bbox: Tuple[int, int, int, int], options: Options) -> Tuple[bytes, int, int]:
    import numpy as np  # noqa: PLC0415
    from PIL import Image  # noqa: PLC0415

    width, height = image.size
    pad = options.padding
    crop = (max(bbox[0] - pad, 0), max(bbox[1] - pad, 0), min(bbox[2] + pad, width), min(bbox[3] + pad, height))
    out = image.convert("RGBA")
    out.putalpha(Image.fromarray(mask.astype(np.uint8) * 255, mode="L"))
    out = out.crop(crop)
    if options.background is not None:
        canvas = Image.new("RGBA", out.size, options.background + (255,))
        out = Image.alpha_composite(canvas, out).convert("RGB")
    buffer = io.BytesIO()
    out.save(buffer, format="PNG", optimize=True)
    return buffer.getvalue(), out.width, out.height


def decode_image(data: bytes) -> Any:
    from PIL import Image, ImageOps  # noqa: PLC0415

    Image.MAX_IMAGE_PIXELS = MAX_INPUT_PIXELS
    try:
        image = Image.open(io.BytesIO(data))
        image.load()
    except (OSError, ValueError, Image.DecompressionBombError) as error:
        raise SegmentError(f"not an image this plugin can read: {error}", kind="invalid_input") from None
    return ImageOps.exif_transpose(image).convert("RGB")


def segment(data: bytes, options: Options, models: Optional[Models] = None) -> Result:
    """Find the garments of the main person in an image and cut each category out as a transparent PNG."""
    import numpy as np  # noqa: PLC0415

    models = models or _models
    image = decode_image(data)
    width, height = image.size
    categories = options.categories
    detected = _detect(image, categories, models)
    per_category, boxes = detected.per_category, detected.boxes

    best = per_category.argmax(axis=1)
    candidates = [
        Detection(categories[int(best[i])].name, float(per_category[i, best[i]]), tuple(float(v) for v in boxes[i]))
        for i in range(len(boxes)) if per_category[i, best[i]] >= options.min_score
    ]
    person = pick_subject(detected.person, boxes)
    whole = (0.0, 0.0, float(width), float(height))
    subject = grow_subject(person, candidates, options.min_score) if person else whole
    detections = select_detections(candidates, subject, options.min_score)
    result = Result(width=width, height=height,
                    subject_bbox=tuple(int(round(v)) for v in subject) if person else None)
    if not detections:
        return result

    segmenter = Segmenter(image, models)
    person_mask = None
    if person:
        candidate = segmenter.mask(subject)
        # A person mask that covers little of its box is a failed one: garments are then not clipped.
        if candidate.sum() >= 0.3 * box_area(subject):
            person_mask = _dilate(candidate, PERSON_MASK_GROW)
    skin = np.zeros((height, width), dtype=bool)
    face = best_inside(detected.exclude, boxes, subject, EXCLUDE_MIN_SCORE)
    if face is not None:
        skin = ellipse_mask(face, width, height)
    worn = {category.name: category.worn for category in categories}
    merged: Dict[str, Any] = {}
    scores: Dict[str, float] = {}
    for detection in detections:
        mask = segmenter.mask(detection.box)
        if person_mask is not None and worn.get(detection.category, True):
            mask = mask & person_mask
        mask = mask & ~skin
        if detection.category in merged:
            merged[detection.category] |= mask
        else:
            merged[detection.category] = mask
        scores[detection.category] = max(scores.get(detection.category, 0.0), detection.score)

    order = [category.name for category in categories]
    for name, mask in sorted(resolve_overlaps(drop_duplicates(merged, scores)).items(), key=lambda kv: order.index(kv[0])):
        mask = drop_specks(mask)
        area = float(mask.sum()) / float(width * height)
        if area < options.min_area:
            continue
        ys, xs = np.nonzero(mask)
        bbox = (int(xs.min()), int(ys.min()), int(xs.max()) + 1, int(ys.max()) + 1)
        png, out_width, out_height = _cutout(image, mask, bbox, options)
        result.items.append(Item(category=name, score=round(scores[name], 3), bbox=bbox, area=round(area, 4),
                                 png=png, width=out_width, height=out_height))
    return result
