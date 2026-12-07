/**
 * Runs the plugin's Python tests (test/test_matting.py). The image tests need numpy and Pillow and skip without
 * them; the model download and checksum tests need only Python 3.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDirectory = join(dirname(fileURLToPath(import.meta.url)), "..");
const python = process.platform === "win32" ? "python" : "python3";

test("python tests", { skip: spawnSync(python, ["--version"]).status !== 0 && "python3 is not installed" }, () => {
  const run = spawnSync(python, ["-m", "unittest", "discover", "-s", "test", "-p", "test_*.py"], { cwd: pluginDirectory, encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});

test("image-matting.remove_background is declared in the manifest", () => {
  const manifest = JSON.parse(readFileSync(join(pluginDirectory, "graphrt-plugin.json"), "utf8"));
  const kinds = manifest.nodes.map((node) => node.kind);
  assert.deepEqual(kinds, ["image-matting.remove_background"]);
  assert.equal(manifest.permissions.secrets, false);
});
