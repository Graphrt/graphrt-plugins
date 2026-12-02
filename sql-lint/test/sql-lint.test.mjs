/**
 * Runs the plugin's Python tests (test/test_lint.py). They need sqlglot (requirements.txt) and skip without
 * it.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const pluginDirectory = join(dirname(fileURLToPath(import.meta.url)), "..");
const python = process.platform === "win32" ? "python" : "python3";

test("python tests", { skip: spawnSync(python, ["--version"]).status !== 0 && "python3 is not installed" }, () => {
  const run = spawnSync(python, ["-m", "unittest", "discover", "-s", "test", "-p", "test_*.py"], { cwd: pluginDirectory, encoding: "utf8" });
  assert.equal(run.status, 0, `${run.stdout}\n${run.stderr}`);
});
