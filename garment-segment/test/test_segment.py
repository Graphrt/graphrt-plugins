"""Tests of the garment-segment plugin. The models are replaced by stubs, so nothing is downloaded.

Run: python3 -m unittest discover -s test (numpy and Pillow are needed for the image tests, which skip without them).
"""

import base64
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

PLUGIN_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, PLUGIN_DIR)

import segment  # noqa: E402
from clip_tokenizer import ClipTokenizer  # noqa: E402

HAS_IMAGING = importlib.util.find_spec("numpy") is not None and importlib.util.find_spec("PIL") is not None

WIDTH, HEIGHT = 100, 200
# Boxes in pixels of the WIDTH x HEIGHT test image, and the prompt that finds each one.
STUB_BOXES = [
    ("a person", (20, 10, 80, 190), 0.4),
    ("a shirt", (25, 40, 75, 100), 0.6),
    ("trousers", (30, 100, 70, 170), 0.5),
    ("a shirt", (85, 5, 99, 20), 0.9),  # outside the person: someone in the background
    ("a dress", (24, 40, 76, 170), 0.25),  # loses to trousers (conflict)
]


class StubModels:
    """Stand-ins for OWLv2 and SlimSAM that find the STUB_BOXES and return a mask that is exactly the box."""

    def __init__(self, boxes=STUB_BOXES):
        self.boxes = boxes
        self.known = []  # every prompt seen, its index is its token (requests may run at the same time)

    def tokenize(self, prompts):
        for prompt in prompts:
            if prompt not in self.known:
                self.known.append(prompt)
        return [[49406, self.known.index(prompt), 49407] for prompt in prompts]

    def detector(self):
        models = self

        class Detector:
            def run(self, names, feeds):
                import numpy as np

                prompts = [models.known[int(row[1])] for row in feeds["input_ids"]]
                queries = len(prompts)
                side = max(WIDTH, HEIGHT)
                logits = np.full((1, len(models.boxes), queries), -10.0, dtype=np.float32)
                centers = np.zeros((1, len(models.boxes), 4), dtype=np.float32)
                for index, (prompt, (x0, y0, x1, y1), score) in enumerate(models.boxes):
                    if prompt not in prompts:
                        continue
                    logits[0, index, prompts.index(prompt)] = np.log(score / (1 - score))
                    centers[0, index] = [(x0 + x1) / 2 / side, (y0 + y1) / 2 / side, (x1 - x0) / side, (y1 - y0) / side]
                return [logits, centers]

        return Detector()

    def sam_encoder(self):
        class Encoder:
            def run(self, names, feeds):
                import numpy as np

                return [np.zeros((1, 256, 64, 64), np.float32), np.zeros((1, 256, 64, 64), np.float32)]

        return Encoder()

    def sam_decoder(self):
        class Decoder:
            def run(self, names, feeds):
                import numpy as np

                points = feeds["input_points"][0, 0]
                labels = list(feeds["input_labels"][0, 0])
                (x0, y0), (x1, y1) = points[labels.index(2)] / 4, points[labels.index(3)] / 4
                masks = np.full((1, 1, 3, 256, 256), -1.0, dtype=np.float32)
                masks[0, 0, 0, int(round(y0)):int(round(y1)), int(round(x0)):int(round(x1))] = 1.0
                masks[0, 0, 1] = 1.0  # the whole image: a poor answer the selection must not take
                return [np.asarray([[[0.9, 0.95, 0.1]]], np.float32), masks]

        return Decoder()


def png_bytes(width=WIDTH, height=HEIGHT, color=(200, 30, 30)):
    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buffer, format="PNG")
    return buffer.getvalue()


class ClipTokenizerTest(unittest.TestCase):
    def tokenizer(self):
        vocab = {"<|startoftext|>": 0, "<|endoftext|>": 1, "!": 2, "a</w>": 3, "h": 4, "i": 5, "j": 6, "a": 7,
                 "b</w>": 8, "hi": 9, "hij": 10, "ab</w>": 11, "hijab</w>": 12, "-</w>": 13, "1</w>": 14}
        data = {
            "model": {"type": "BPE", "end_of_word_suffix": "</w>", "vocab": vocab,
                      "merges": ["h i", "hi j", "a b</w>", "hij ab</w>"]},
            "added_tokens": [{"id": 2, "content": "!"}],
        }
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
            json.dump(data, handle)
        self.addCleanup(os.remove, handle.name)
        return ClipTokenizer.from_file(handle.name)

    def test_words_merge_by_rank_and_end_with_the_word_suffix(self):
        tokenizer = self.tokenizer()
        self.assertEqual(tokenizer.encode("a hijab"), [0, 3, 12, 1])
        self.assertEqual(tokenizer.encode("  A   HIJAB "), [0, 3, 12, 1])

    def test_added_tokens_digits_and_punctuation(self):
        tokenizer = self.tokenizer()
        self.assertEqual(tokenizer.encode("a!"), [0, 3, 2, 1])
        self.assertEqual(tokenizer.encode("a-1"), [0, 3, 13, 14, 1])

    def test_other_files_are_refused(self):
        with tempfile.NamedTemporaryFile("w", suffix=".json", delete=False) as handle:
            json.dump({"model": {"type": "WordPiece"}}, handle)
        self.addCleanup(os.remove, handle.name)
        with self.assertRaises(ValueError):
            ClipTokenizer.from_file(handle.name)

    def test_the_pinned_owlv2_tokenizer_when_it_is_there(self):
        path = os.path.join(segment.model_dir(), segment.TOKENIZER)
        if not os.path.isfile(path):
            self.skipTest("the OWLv2 tokenizer has not been downloaded")
        tokenizer = ClipTokenizer.from_file(path)
        # ids of Hugging Face `tokenizers` 0.23 for the same file
        self.assertEqual(tokenizer.encode("a hijab"), [49406, 320, 31407, 49407])
        self.assertEqual(tokenizer.encode("a headscarf covering the hair"),
                         [49406, 320, 1603, 13365, 9462, 518, 2225, 49407])
        self.assertEqual(tokenizer.encode("high-heels!!"), [49406, 1400, 268, 10909, 0, 0, 49407])


class ModelDownloadTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        patcher = mock.patch.dict(os.environ, {segment.MODEL_DIR_ENV: self.directory.name, segment.OFFLINE_ENV: ""})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.directory.cleanup)
        self.content = b"onnx model bytes"
        self.asset = segment.Asset("tiny.onnx", "https://example.com/tiny.onnx",
                                   hashlib.sha256(self.content).hexdigest(), len(self.content))

    def fetch_bytes(self, content):
        calls = []

        def fetch(url, out, limit):
            calls.append((url, limit))
            out.write(content)

        return fetch, calls

    def test_downloads_once_and_reuses_the_verified_file(self):
        fetch, calls = self.fetch_bytes(self.content)
        path = segment.ensure_asset(self.asset, fetch)
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), self.content)
        self.assertEqual(segment.ensure_asset(self.asset, fetch), path)
        self.assertEqual(calls, [("https://example.com/tiny.onnx", len(self.content))])

    def test_a_file_with_another_checksum_is_refused_and_not_kept(self):
        fetch, _ = self.fetch_bytes(b"tampered")
        with self.assertRaises(segment.SegmentError) as caught:
            segment.ensure_asset(self.asset, fetch)
        self.assertEqual(caught.exception.kind, "model_checksum")
        self.assertEqual(os.listdir(self.directory.name), [])

    def test_a_tampered_cached_file_is_replaced(self):
        with open(os.path.join(self.directory.name, "tiny.onnx"), "wb") as handle:
            handle.write(b"old")
        fetch, calls = self.fetch_bytes(self.content)
        segment.ensure_asset(self.asset, fetch)
        self.assertEqual(len(calls), 1)

    def test_offline_refuses_to_download(self):
        fetch, calls = self.fetch_bytes(self.content)
        with mock.patch.dict(os.environ, {segment.OFFLINE_ENV: "1"}):
            with self.assertRaises(segment.SegmentError) as caught:
                segment.ensure_asset(self.asset, fetch)
        self.assertEqual((caught.exception.kind, calls), ("model_missing", []))

    def test_network_errors_are_retryable(self):
        def fetch(url, out, limit):
            raise OSError("connection reset")

        with self.assertRaises(segment.SegmentError) as caught:
            segment.ensure_asset(self.asset, fetch)
        self.assertTrue(caught.exception.retryable)

    def test_pinned_files_use_https_full_checksums_and_one_revision(self):
        for asset in segment.ASSETS.values():
            self.assertTrue(asset.url.startswith("https://huggingface.co/"), asset.name)
            self.assertRegex(asset.url, r"/resolve/[0-9a-f]{40}/", asset.name)
            self.assertRegex(asset.sha256, r"^[0-9a-f]{64}$")
        for name in (segment.DETECTOR, segment.TOKENIZER, segment.SAM_ENCODER, segment.SAM_DECODER):
            self.assertIn(name, segment.ASSETS)


class CategoriesTest(unittest.TestCase):
    def test_defaults_subsets_and_custom_prompts(self):
        self.assertEqual([c.name for c in segment.build_categories(None, None)], list(segment.CATEGORY_NAMES))
        picked = segment.build_categories(["shoes", "hijab"], None)
        self.assertEqual([c.name for c in picked], ["shoes", "hijab"])
        custom = segment.build_categories(["hijab"], {"hijab": ["a khimar"], "scarf": "a neck scarf"})
        self.assertEqual([(c.name, c.prompts) for c in custom], [("hijab", ("a khimar",)), ("scarf", ("a neck scarf",))])
        self.assertFalse(next(c for c in segment.build_categories(None, None) if c.name == "bag").worn)

    def test_bad_categories_are_invalid_config(self):
        cases = [
            (["socks"], None),
            (["top", "top"], None),
            (None, {"bad name!": ["x"]}),
            (None, {"scarf": []}),
            (None, {"scarf": ["x"] * 9}),
            (None, {"scarf": ["x" * 81]}),
            (None, {f"c{i}": ["x"] for i in range(9)}),
        ]
        for names, prompts in cases:
            with self.assertRaises(segment.SegmentError, msg=(names, prompts)) as caught:
                segment.build_categories(names, prompts)
            self.assertEqual(caught.exception.kind, "invalid_config")

    def test_colors(self):
        self.assertEqual(segment.parse_color("#fff"), (255, 255, 255))
        with self.assertRaises(segment.SegmentError):
            segment.parse_color("white")


class GeometryTest(unittest.TestCase):
    def test_boxes(self):
        self.assertAlmostEqual(segment.iou((0, 0, 10, 10), (5, 0, 15, 10)), 1 / 3)
        self.assertEqual(segment.inside_share((0, 0, 10, 10), (0, 0, 5, 10)), 0.5)
        self.assertEqual(segment.box_area((5, 5, 1, 1)), 0)

    def test_detections_of_the_subject(self):
        subject = (0, 0, 100, 200)
        found = segment.select_detections([
            segment.Detection("top", 0.6, (10, 20, 90, 100)),
            segment.Detection("outerwear", 0.4, (11, 21, 89, 99)),  # the same box: the higher score wins
            segment.Detection("bottom", 0.5, (20, 100, 80, 190)),
            segment.Detection("bag", 0.9, (150, 0, 190, 40)),  # outside the subject
            segment.Detection("shoes", 0.1, (20, 185, 80, 200)),  # under min_score
            segment.Detection("shoes", 0.5, (20, 80, 40, 95)),  # a shoe at the waist is not worn
            segment.Detection("shoes", 0.3, (20, 180, 80, 200)),
        ], subject, 0.2)
        self.assertEqual([d.category for d in found], ["top", "bottom", "shoes"])

    def test_a_carried_item_does_not_hide_the_garment_in_its_box(self):
        subject = (0, 0, 100, 200)
        candidates = [segment.Detection("bag", 0.5, (10, 20, 90, 100)),  # a backpack seen from the front
                      segment.Detection("top", 0.4, (11, 21, 89, 99))]
        self.assertEqual([d.category for d in segment.select_detections(candidates, subject, 0.2, ["bag"])],
                         ["bag", "top"])
        self.assertEqual([d.category for d in segment.select_detections(candidates, subject, 0.2)], ["bag"])

    def test_a_hijab_covers_the_head(self):
        face = (40, 30, 60, 60)
        self.assertTrue(segment.covers_head((30, 10, 70, 90), face))
        self.assertFalse(segment.covers_head((30, 55, 70, 90), face))  # a scarf around the neck
        self.assertTrue(segment.covers_head((30, 55, 70, 90), None))

    def test_one_piece_by_score(self):
        dress = segment.Detection("dress", 0.6, (10, 20, 90, 190))
        skirt = segment.Detection("bottom", 0.7, (15, 100, 85, 190))
        self.assertTrue(segment.one_piece_by_score(dress, [skirt]))
        self.assertFalse(segment.one_piece_by_score(dress, [segment.Detection("bottom", 0.8, skirt.box)]))
        self.assertFalse(segment.one_piece_by_score(segment.Detection("dress", 0.35, dress.box), []))

    @unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
    def test_outerwear_is_top_only_without_a_top_and_with_a_top_score(self):
        import numpy as np

        outer_mask = np.ones((10, 10), bool)
        tunic = segment.Detection("outerwear", 0.4, (0, 0, 10, 10), {"outerwear": 0.4, "top": 0.3})
        hoodie = segment.Detection("outerwear", 0.4, (0, 0, 10, 10), {"outerwear": 0.4, "top": 0.1})
        self.assertTrue(segment.outerwear_is_top(tunic, {"outerwear": outer_mask}))
        self.assertFalse(segment.outerwear_is_top(hoodie, {"outerwear": outer_mask}))
        inner = np.zeros((10, 10), bool)
        inner[:, 3:7] = True  # a shirt under an open jacket
        self.assertFalse(segment.outerwear_is_top(tunic, {"outerwear": outer_mask, "top": inner}))

    def test_the_subject_grows_by_confident_garments_that_touch_it(self):
        grown = segment.grow_subject((20, 50, 80, 190), [
            segment.Detection("hijab", 0.5, (30, 20, 70, 80)),
            segment.Detection("bag", 0.25, (70, 100, 99, 150)),  # not confident enough
        ], 0.2)
        self.assertEqual(grown, (20, 20, 80, 190))

    @unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
    def test_main_subject_prefers_a_large_person(self):
        import numpy as np

        boxes = np.asarray([(0, 0, 10, 20), (10, 10, 90, 190)], dtype=np.float32)
        self.assertEqual(segment.pick_subject(np.asarray([0.3, 0.2]), boxes), (10.0, 10.0, 90.0, 190.0))
        self.assertIsNone(segment.pick_subject(np.asarray([0.01, 0.02]), boxes))

    @unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
    def test_overlaps_go_to_the_smaller_mask_and_duplicates_to_the_higher_score(self):
        import numpy as np

        big = np.zeros((10, 10), bool)
        big[0:8, :] = True
        small = np.zeros((10, 10), bool)
        small[0:3, 0:3] = True
        resolved = segment.resolve_overlaps({"top": big, "hijab": small})
        self.assertEqual((int(resolved["hijab"].sum()), int(resolved["top"].sum())), (9, 71))
        kept = segment.drop_duplicates({"top": big, "bag": big.copy(), "hijab": small}, {"top": 0.6, "bag": 0.4,
                                                                                          "hijab": 0.5})
        self.assertEqual(sorted(kept), ["hijab", "top"])
        face = segment.ellipse_mask((2, 2, 8, 8), 10, 10)
        self.assertTrue(face[5, 5] and not face[0, 0])

    @unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
    def test_halves_of_one_color_are_one_piece(self):
        import numpy as np

        mask = np.ones((100, 50), bool)
        pixels = np.zeros((100, 50, 3), np.uint8)
        pixels[:] = (150, 120, 200)  # lilac all over
        self.assertTrue(segment.halves_match(pixels, mask, (0, 0, 50, 100)))
        pixels[50:] = (110, 70, 30)  # a brown batik skirt under a lilac top
        self.assertFalse(segment.halves_match(pixels, mask, (0, 0, 50, 100)))

    @unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
    def test_dress_against_top_and_bottom(self):
        import numpy as np

        subject = (0, 0, 50, 100)
        mask = np.ones((100, 50), bool)
        same = np.zeros((100, 50, 3), np.uint8)
        same[:] = (40, 40, 40)
        two = same.copy()
        two[50:] = (200, 180, 40)

        def detections(dress_score=0.6, with_top=False):
            found = [segment.Detection("dress", dress_score, (0, 5, 50, 95)),
                     segment.Detection("bottom", 0.5, (0, 45, 50, 95)),
                     segment.Detection("hijab", 0.5, (10, 0, 40, 20)),
                     segment.Detection("hijab", 0.3, (0, 0, 50, 60))]  # a second hijab box: never merged
            if with_top:
                found.append(segment.Detection("top", 0.4, (0, 10, 50, 45)))
            return found

        def kept(found, pixels):
            head = np.zeros((100, 50), bool)
            head[0:12, 15:35] = True
            masks = {i: head if d.category == "hijab" else mask for i, d in enumerate(found)}
            return sorted(found[i].category for i in segment.resolve_one_piece(found, masks, pixels, subject, {}))

        self.assertEqual(kept(detections(), same), ["dress", "hijab"])  # a gamis: one garment
        self.assertEqual(kept(detections(), two), ["bottom", "hijab", "top"])  # a kebaya over a skirt
        self.assertEqual(kept(detections(with_top=True), two), ["bottom", "hijab", "top"])
        self.assertEqual(kept(detections(dress_score=0.3), same), ["bottom", "hijab"])  # too weak a dress

    @unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
    def test_bags_lose_the_clothes_under_them_and_straps_alone_are_not_a_bag(self):
        import numpy as np

        top = np.zeros((200, 100), bool)
        top[40:100, 20:80] = True
        bag = np.zeros((200, 100), bool)
        bag[40:100, 20:80] = True  # the shirt under the bag's box
        bag[90:120, 60:95] = True  # the bag itself
        carved = segment.carve_carried({"top": top, "bag": bag}, {"top": True, "bag": False})
        self.assertFalse((carved["bag"] & top).any())
        self.assertTrue(carved["top"].sum() == top.sum())
        self.assertTrue(segment.has_body(carved["bag"], 100))
        straps = np.zeros((200, 100), bool)
        straps[30:120, 25:29] = True
        straps[30:120, 71:75] = True
        self.assertFalse(segment.has_body(straps, 100))
        self.assertFalse(segment.has_body(np.zeros((10, 10), bool), 100))

    @unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
    def test_stray_bits_are_dropped_and_a_second_shoe_is_kept(self):
        import numpy as np

        mask = np.zeros((100, 200), bool)
        mask[60:90, 10:60] = True  # left shoe, 1500 px
        mask[62:90, 120:170] = True  # right shoe, 1400 px
        mask[2:6, 190:194] = True  # a speck in a corner, 16 px
        cleaned = segment.drop_specks(mask)
        self.assertEqual(int(cleaned.sum()), 1500 + 1400)
        self.assertFalse(cleaned[2:6, 190:194].any())
        # on a coarse grid (one cell is several pixels) a part keeps its exact pixels
        coarse = segment.drop_specks(mask, grid=40)
        self.assertEqual(int(coarse.sum()), 1500 + 1400)
        # a single part, or nothing, comes back unchanged
        single = np.zeros((10, 10), bool)
        single[2:5, 2:5] = True
        self.assertTrue((segment.drop_specks(single) == single).all())
        self.assertFalse(segment.drop_specks(np.zeros((10, 10), bool)).any())


@unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
class SegmentTest(unittest.TestCase):
    def test_one_cutout_per_category_of_the_main_person(self):
        from PIL import Image

        result = segment.segment(png_bytes(), segment.Options(), StubModels())
        self.assertEqual((result.width, result.height, result.subject_bbox), (WIDTH, HEIGHT, (20, 10, 80, 190)))
        self.assertEqual([item.category for item in result.items], ["top", "bottom"])
        top, bottom = result.items
        self.assertEqual((top.score, bottom.score), (0.6, 0.5))
        self.assertLessEqual(abs(top.bbox[0] - 25) + abs(top.bbox[1] - 40) + abs(top.bbox[2] - 75)
                             + abs(top.bbox[3] - 100), 8)
        image = Image.open(io.BytesIO(top.png))
        self.assertEqual(image.mode, "RGBA")
        self.assertEqual(image.size, (top.width, top.height))
        self.assertEqual(image.getpixel((0, 0))[3], 0)  # the padding is transparent
        self.assertEqual(image.getpixel((top.width // 2, top.height // 2)), (200, 30, 30, 255))

    def test_background_padding_and_category_choice(self):
        from PIL import Image

        options = segment.Options(categories=segment.build_categories(["bottom"], None), padding=0,
                                  background=(255, 255, 255))
        result = segment.segment(png_bytes(), options, StubModels())
        self.assertEqual([item.category for item in result.items], ["bottom"])
        image = Image.open(io.BytesIO(result.items[0].png))
        self.assertEqual(image.mode, "RGB")

    def test_no_person_means_the_whole_image(self):
        boxes = [("a shirt", (10, 10, 90, 120), 0.5)]
        result = segment.segment(png_bytes(), segment.Options(), StubModels(boxes))
        self.assertIsNone(result.subject_bbox)
        self.assertEqual([item.category for item in result.items], ["top"])

    def test_nothing_found(self):
        result = segment.segment(png_bytes(), segment.Options(min_score=0.95), StubModels())
        self.assertEqual(result.items, [])

    def test_bad_input(self):
        with self.assertRaises(segment.SegmentError) as caught:
            segment.segment(b"not an image", segment.Options(), StubModels())
        self.assertEqual(caught.exception.kind, "invalid_input")

    def test_an_image_over_the_pixel_limit_is_refused_before_it_is_decoded(self):
        data = png_bytes()
        with mock.patch.object(segment, "MAX_INPUT_PIXELS", WIDTH * HEIGHT - 1):
            with mock.patch("PIL.Image.Image.load", side_effect=AssertionError("decoded")):
                with self.assertRaises(segment.SegmentError) as caught:
                    segment.decode_image(data)
        self.assertEqual(caught.exception.kind, "invalid_input")
        self.assertIn("megapixels", caught.exception.message)

    def test_a_truncated_image_is_invalid_input(self):
        with self.assertRaises(segment.SegmentError) as caught:
            segment.decode_image(png_bytes()[:40])
        self.assertEqual(caught.exception.kind, "invalid_input")

    def test_the_best_detections_only_are_segmented(self):
        boxes = [("a person", (0, 0, 100, 200), 0.4)] + [
            ("a hat", (i * 4, 0, i * 4 + 3, 10), 0.5 + i / 1000) for i in range(segment.MAX_DETECTIONS + 6)]
        seen = []
        original = segment.Segmenter.mask

        def spy(self, box):
            seen.append(box)
            return original(self, box)

        with mock.patch.object(segment.Segmenter, "mask", spy):
            segment.segment(png_bytes(), segment.Options(), StubModels(boxes))
        self.assertLessEqual(len(seen), segment.MAX_DETECTIONS + 1)  # the subject's own mask is one more


@unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
class ProtocolTest(unittest.TestCase):
    """plugin.py over the graphrt protocol, with the stub models patched in."""

    def exchange(self, messages):
        runner = (
            "import sys, runpy; sys.path.insert(0, sys.argv[1]); import segment, test_segment;"
            "segment._models = test_segment.StubModels();"
            "runpy.run_path(sys.argv[2], run_name='__main__')"
        )
        stdin = "".join(json.dumps({"jsonrpc": "2.0", **m}) + "\n" for m in messages)
        process = subprocess.run(
            [sys.executable, "-c", runner, os.path.dirname(os.path.abspath(__file__)),
             os.path.join(PLUGIN_DIR, "plugin.py")],
            input=stdin, capture_output=True, text=True, timeout=60, cwd=PLUGIN_DIR,
            env={**os.environ, "PYTHONPATH": PLUGIN_DIR},
        )
        return {reply.get("id"): reply for reply in map(json.loads, filter(str.strip, process.stdout.splitlines()))}

    def run_node(self, rid, config, **extra):
        params = {"request_id": rid, "kind": "garment-segment.segment", "node_id": "n", "attempt": 1,
                  "config": config, **extra}
        return {"id": rid, "method": "node.run", "params": params}

    def test_files_come_in_and_go_out(self):
        with tempfile.TemporaryDirectory() as directory:
            source = os.path.join(directory, "ootd.png")
            with open(source, "wb") as handle:
                handle.write(png_bytes())
            out = os.path.join(directory, "out")
            os.mkdir(out)
            by_path = {"$file": True, "name": "ootd.png", "path": source}
            inline = {"$file": True, "name": "ootd.png", "data_base64": base64.b64encode(png_bytes()).decode()}
            replies = self.exchange([
                {"id": "i", "method": "initialize", "params": {}},
                self.run_node("a", {"image": by_path}, output_dir=out),
                self.run_node("b", {"image": [inline], "categories": ["bottom"], "background": "#fff"}),
                self.run_node("c", {"image": {"name": "x"}}),
                self.run_node("d", {"image": by_path, "padding": 1.5}),
                self.run_node("e", {"image": by_path, "min_score": 3}),
                self.run_node("f", {"image": by_path, "categories": ["socks"]}),
            ])
            self.assertIn("result", replies["a"], replies["a"])
            outputs = replies["a"]["result"]["outputs"]
            self.assertEqual((outputs["categories"], outputs["count"]), (["top", "bottom"], 2))
            self.assertEqual((outputs["width"], outputs["height"], outputs["subject_bbox"]), (100, 200, [20, 10, 80, 190]))
            top = outputs["items"][0]
            self.assertEqual(sorted(top), ["area", "bbox", "category", "height", "image", "score", "width"])
            spec = top["image"]["$file_out"]
            self.assertEqual(spec, {"path": os.path.join(out, "ootd-top.png"), "name": "ootd-top.png",
                                    "mime": "image/png"})
            self.assertTrue(os.path.getsize(spec["path"]) > 0)
            items = replies["b"]["result"]["outputs"]["items"]
            self.assertEqual([item["category"] for item in items], ["bottom"])
            self.assertTrue(base64.b64decode(items[0]["image"]["$file_out"]["data_base64"]).startswith(b"\x89PNG"))
            self.assertEqual(replies["c"]["error"]["data"]["kind"], "invalid_input")
            for rid in "def":
                self.assertEqual(replies[rid]["error"]["data"]["kind"], "invalid_config", replies[rid])

    def test_bad_values_and_files_are_clear_errors(self):
        with tempfile.TemporaryDirectory() as directory:
            source = os.path.join(directory, "..weird name?.png")
            with open(source, "wb") as handle:
                handle.write(png_bytes())
            by_path = {"$file": True, "name": "../../etc/pass wd.png", "path": source}
            missing = {"$file": True, "name": "gone.png", "path": os.path.join(directory, "gone.png")}
            huge = os.path.join(directory, "huge.png")
            with open(huge, "wb") as handle:
                handle.truncate(33 * 1024 * 1024)  # a sparse file: only its size matters
            big = {"$file": True, "name": "big.png", "path": huge}
            out = os.path.join(directory, "out")
            os.mkdir(out)
            replies = self.exchange([
                {"id": "i", "method": "initialize", "params": {}},
                self.run_node("a", {"image": by_path, "min_score": True}),
                self.run_node("b", {"image": missing}),
                self.run_node("c", {"image": big}),
                self.run_node("d", {"image": by_path, "padding": "4", "min_score": "0.3"}, output_dir=out),
                self.run_node("e", {"image": by_path, "min_area": "lots"}),
            ])
            self.assertEqual(replies["a"]["error"]["data"]["kind"], "invalid_config", replies["a"])
            self.assertEqual(replies["b"]["error"]["data"]["kind"], "invalid_input", replies["b"])
            self.assertEqual(replies["c"]["error"]["data"]["kind"], "invalid_input", replies["c"])
            self.assertIn("MiB", replies["c"]["error"]["message"])
            self.assertIn("result", replies["d"], replies["d"])  # numbers as text are accepted
            names = sorted(os.listdir(out))
            self.assertEqual(names, ["pass_wd-bottom.png", "pass_wd-top.png"])  # never outside output_dir
            self.assertEqual(replies["e"]["error"]["data"]["kind"], "invalid_config")

    def test_a_model_failure_has_a_clear_kind(self):
        with tempfile.TemporaryDirectory() as directory:
            source = os.path.join(directory, "a.png")
            with open(source, "wb") as handle:
                handle.write(png_bytes())
            runner = (
                "import sys, runpy; sys.path.insert(0, sys.argv[1]); import segment, test_segment;"
                "boom = test_segment.StubModels();"
                "boom.detector = lambda: (_ for _ in ()).throw(RuntimeError('onnx exploded'));"
                "segment._models = boom;"
                "runpy.run_path(sys.argv[2], run_name='__main__')"
            )
            messages = [{"id": "i", "method": "initialize", "params": {}},
                        self.run_node("a", {"image": {"$file": True, "name": "a.png", "path": source}})]
            stdin = "".join(json.dumps({"jsonrpc": "2.0", **m}) + "\n" for m in messages)
            process = subprocess.run(
                [sys.executable, "-c", runner, os.path.dirname(os.path.abspath(__file__)),
                 os.path.join(PLUGIN_DIR, "plugin.py")],
                input=stdin, capture_output=True, text=True, timeout=60, cwd=PLUGIN_DIR,
                env={**os.environ, "PYTHONPATH": PLUGIN_DIR})
            replies = {r.get("id"): r for r in map(json.loads, filter(str.strip, process.stdout.splitlines()))}
            self.assertEqual(replies["a"]["error"]["data"]["kind"], "segment_failed", replies["a"])


if __name__ == "__main__":
    unittest.main()
