"""Tests of the image-matting plugin. The model is replaced by a stub, so nothing is downloaded.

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

import matting  # noqa: E402

HAS_IMAGING = importlib.util.find_spec("numpy") is not None and importlib.util.find_spec("PIL") is not None


class FakeInput:
    name = "input.1"


class CenterSession:
    """A stand-in for the model: the middle half of the image is the object."""

    def get_inputs(self):
        return [FakeInput()]

    def run(self, _outputs, feeds):
        import numpy as np

        tensor = next(iter(feeds.values()))
        size = tensor.shape[-1]
        prediction = np.zeros((1, 1, size, size), dtype=np.float32)
        prediction[:, :, size // 4: 3 * size // 4, size // 4: 3 * size // 4] = 1.0
        return [prediction]


def png_bytes(width=64, height=48, color=(200, 30, 30)):
    from PIL import Image

    buffer = io.BytesIO()
    Image.new("RGB", (width, height), color).save(buffer, format="PNG")
    return buffer.getvalue()


class ModelDownloadTest(unittest.TestCase):
    def setUp(self):
        self.directory = tempfile.TemporaryDirectory()
        patcher = mock.patch.dict(os.environ, {matting.MODEL_DIR_ENV: self.directory.name, matting.OFFLINE_ENV: ""})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(self.directory.cleanup)
        self.content = b"onnx model bytes"
        self.model = matting.Model(
            name="tiny", url="https://example.com/tiny.onnx", sha256=hashlib.sha256(self.content).hexdigest(),
            size_bytes=len(self.content), input_size=8, mean=(0, 0, 0), std=(1, 1, 1), description="test",
        )

    def fetch_bytes(self, content):
        calls = []

        def fetch(url, out, limit):
            calls.append((url, limit))
            out.write(content)

        return fetch, calls

    def test_downloads_once_and_reuses_the_verified_file(self):
        fetch, calls = self.fetch_bytes(self.content)
        path = matting.ensure_model(self.model, fetch)
        with open(path, "rb") as handle:
            self.assertEqual(handle.read(), self.content)
        self.assertEqual(matting.ensure_model(self.model, fetch), path)
        self.assertEqual(calls, [("https://example.com/tiny.onnx", len(self.content))])

    def test_a_file_with_another_checksum_is_refused_and_not_kept(self):
        fetch, _ = self.fetch_bytes(b"tampered")
        with self.assertRaises(matting.MattingError) as caught:
            matting.ensure_model(self.model, fetch)
        self.assertEqual(caught.exception.kind, "model_checksum")
        self.assertEqual(os.listdir(self.directory.name), [])

    def test_a_tampered_cached_file_is_replaced(self):
        with open(os.path.join(self.directory.name, "tiny.onnx"), "wb") as handle:
            handle.write(b"old")
        fetch, calls = self.fetch_bytes(self.content)
        matting.ensure_model(self.model, fetch)
        self.assertEqual(len(calls), 1)

    def test_offline_refuses_to_download(self):
        fetch, calls = self.fetch_bytes(self.content)
        with mock.patch.dict(os.environ, {matting.OFFLINE_ENV: "1"}):
            with self.assertRaises(matting.MattingError) as caught:
                matting.ensure_model(self.model, fetch)
        self.assertEqual((caught.exception.kind, calls), ("model_missing", []))

    def test_network_errors_are_retryable(self):
        def fetch(url, out, limit):
            raise OSError("connection reset")

        with self.assertRaises(matting.MattingError) as caught:
            matting.ensure_model(self.model, fetch)
        self.assertTrue(caught.exception.retryable)

    def test_pinned_models_use_https_and_full_checksums(self):
        for model in matting.MODELS.values():
            self.assertTrue(model.url.startswith("https://"), model.name)
            self.assertRegex(model.sha256, r"^[0-9a-f]{64}$")
        self.assertIn(matting.DEFAULT_MODEL, matting.MODELS)

    def test_colors(self):
        self.assertEqual(matting.parse_color("#fff"), (255, 255, 255))
        self.assertEqual(matting.parse_color("10a0Ff"), (16, 160, 255))
        with self.assertRaises(matting.MattingError):
            matting.parse_color("white")


@unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
class RemoveBackgroundTest(unittest.TestCase):
    def run_matting(self, **options):
        return matting.remove_background(png_bytes(), matting.Options(model="u2netp", **options), lambda model: CenterSession())

    def test_cutout_is_transparent_outside_the_object(self):
        from PIL import Image

        result = self.run_matting()
        image = Image.open(io.BytesIO(result.png))
        self.assertEqual((image.mode, image.size), ("RGBA", (64, 48)))
        self.assertEqual(image.getpixel((0, 0))[3], 0)
        self.assertEqual(image.getpixel((32, 24)), (200, 30, 30, 255))
        self.assertAlmostEqual(result.coverage, 0.25, delta=0.05)

    def test_background_crop_and_mask(self):
        from PIL import Image

        result = self.run_matting(background=(255, 255, 255), crop=True, padding=2)
        image = Image.open(io.BytesIO(result.png))
        self.assertEqual(image.mode, "RGB")
        self.assertLess(image.size[0], 64)
        mask = Image.open(io.BytesIO(self.run_matting(output="mask").png))
        self.assertEqual((mask.mode, mask.getpixel((0, 0)), mask.getpixel((32, 24))), ("L", 0, 255))

    def test_unreadable_input_is_invalid(self):
        with self.assertRaises(matting.MattingError) as caught:
            matting.remove_background(b"not an image", matting.Options(), lambda model: CenterSession())
        self.assertEqual(caught.exception.kind, "invalid_input")

    def test_image_over_the_pixel_cap_is_refused_before_decoding(self):
        with mock.patch.object(matting, "MAX_INPUT_PIXELS", 100):
            with self.assertRaises(matting.MattingError) as caught:
                matting.remove_background(png_bytes(64, 48), matting.Options(), lambda model: CenterSession())
        self.assertEqual(caught.exception.kind, "invalid_input")

    def test_model_failure_is_one_clear_error(self):
        class Broken(CenterSession):
            def run(self, _outputs, feeds):
                raise RuntimeError("onnx exploded")

        with self.assertRaises(matting.MattingError) as caught:
            matting.remove_background(png_bytes(), matting.Options(model="u2netp"), lambda model: Broken())
        self.assertEqual(caught.exception.kind, "model_failure")


@unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
class ProtocolTest(unittest.TestCase):
    """plugin.py over the graphrt protocol, with the stub model patched in."""

    def exchange(self, messages, env=None):
        runner = (
            "import sys, runpy; sys.path.insert(0, sys.argv[1]); import matting, test_matting;"
            "matting._session = lambda model: test_matting.CenterSession();"
            "runpy.run_path(sys.argv[2], run_name='__main__')"
        )
        stdin = "".join(json.dumps({"jsonrpc": "2.0", **m}) + "\n" for m in messages)
        process = subprocess.run(
            [sys.executable, "-c", runner, os.path.dirname(os.path.abspath(__file__)), os.path.join(PLUGIN_DIR, "plugin.py")],
            input=stdin, capture_output=True, text=True, timeout=60, cwd=PLUGIN_DIR,
            env={**os.environ, "PYTHONPATH": PLUGIN_DIR, **(env or {})},
        )
        return {reply.get("id"): reply for reply in map(json.loads, filter(str.strip, process.stdout.splitlines()))}

    def run_node(self, rid, config, **extra):
        params = {"request_id": rid, "kind": "image-matting.remove_background", "node_id": "n", "attempt": 1,
                  "config": config, **extra}
        return {"id": rid, "method": "node.run", "params": params}

    def test_files_come_in_and_go_out(self):
        with tempfile.TemporaryDirectory() as directory:
            source = os.path.join(directory, "shirt.png")
            with open(source, "wb") as handle:
                handle.write(png_bytes())
            out = os.path.join(directory, "out")
            os.mkdir(out)
            by_path = {"$file": True, "name": "shirt.png", "path": source}
            inline = {"$file": True, "name": "shirt.png", "data_base64": base64.b64encode(png_bytes()).decode()}
            replies = self.exchange([
                {"id": "i", "method": "initialize", "params": {}},
                self.run_node("a", {"image": by_path, "model": "u2netp"}, output_dir=out),
                self.run_node("b", {"image": [inline], "model": "u2netp", "output": "mask"}),
                self.run_node("c", {"image": {"name": "x"}}),
                self.run_node("d", {"image": by_path, "model": "rembg-xl"}),
                self.run_node("e", {"image": by_path, "crop": "maybe"}),
                self.run_node("f", {"image": by_path, "padding": "abc"}),
                self.run_node("g", {"image": by_path, "padding": 2000}),
                self.run_node("h", {"image": by_path, "padding": 2.5}),
                self.run_node("i2", {"image": by_path, "background": "white"}),
                self.run_node("j", {"image": by_path, "output": "mask", "background": "#fff"}),
                self.run_node("k", {"image": {"$file": True, "name": "x.png", "path": os.path.join(directory, "missing.png")}}),
                self.run_node("l", {"image": by_path, "model": "u2netp", "crop": "true", "padding": "3"}),
                self.run_node("m", {"image": {"$file": True, "name": "../../evil.png", "data_base64": base64.b64encode(png_bytes()).decode()},
                                    "model": "u2netp"}, output_dir=out),
            ])
            for rid in ("e", "f", "g", "h", "i2", "j"):
                self.assertEqual(replies[rid]["error"]["data"]["kind"], "invalid_config", rid)
            self.assertEqual(replies["k"]["error"]["data"]["kind"], "invalid_input")
            self.assertIn("result", replies["l"], replies["l"])
            self.assertLess(replies["l"]["result"]["outputs"]["width"], 64)
            # a hostile file name cannot leave the output directory
            evil = replies["m"]["result"]["outputs"]["image"]["$file_out"]
            self.assertEqual(os.path.dirname(evil["path"]), out)
            self.assertIn("result", replies["a"], replies["a"])
            outputs = replies["a"]["result"]["outputs"]
            spec = outputs["image"]["$file_out"]
            self.assertEqual(spec, {"path": os.path.join(out, "shirt-cutout.png"), "name": "shirt-cutout.png", "mime": "image/png"})
            self.assertTrue(os.path.getsize(spec["path"]) > 0)
            self.assertEqual((outputs["width"], outputs["height"], outputs["model"]), (64, 48, "u2netp"))
            spec = replies["b"]["result"]["outputs"]["image"]["$file_out"]
            self.assertEqual(spec["name"], "shirt-mask.png")
            self.assertTrue(base64.b64decode(spec["data_base64"]).startswith(b"\x89PNG"))
            self.assertEqual(replies["c"]["error"]["data"]["kind"], "invalid_input")
            self.assertEqual(replies["d"]["error"]["data"]["kind"], "invalid_config")


@unittest.skipUnless(HAS_IMAGING, "numpy and Pillow are not installed")
class SizeCapTest(unittest.TestCase):
    def test_oversized_file_is_refused_before_reading(self):
        import plugin

        with tempfile.NamedTemporaryFile(suffix=".png") as handle:
            handle.write(png_bytes())
            handle.flush()
            with mock.patch.object(plugin, "MAX_FILE_BYTES", 10):
                with self.assertRaises(plugin.PluginError) as caught:
                    plugin._read_image({"$file": True, "name": "a.png", "path": handle.name})
        self.assertEqual(caught.exception.kind, "invalid_input")


class ManifestKindTest(unittest.TestCase):
    def test_remove_background_is_declared_and_registered(self):
        with open(os.path.join(PLUGIN_DIR, "graphrt-plugin.json"), encoding="utf-8") as handle:
            manifest = json.load(handle)
        kinds = [node["kind"] for node in manifest["nodes"]]
        self.assertEqual(kinds, ["image-matting.remove_background"])
        self.assertEqual(manifest["limits"]["max_file_bytes"], 32 * 1024 * 1024)


if __name__ == "__main__":
    unittest.main()
