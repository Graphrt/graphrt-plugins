import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";
import { findUnreleasedTags } from "../find-unreleased.mjs";

test("lists only the plugin and skill versions without a release tag, plugins first", () => {
  const tags = findUnreleasedTags({
    plugins: [{ name: "zeta", version: "0.2.0" }, { name: "alpha", version: "1.0.0" }, { name: "beta", version: "0.1.0" }],
    skills: [{ name: "writer", version: "0.1.1" }, { name: "reader", version: "0.1.0" }],
    existingTags: new Set(["beta-v0.1.0", "zeta-v0.1.0", "skill-reader-v0.1.0"]),
  });
  assert.deepEqual(tags, ["alpha-v1.0.0", "zeta-v0.2.0", "skill-writer-v0.1.1"]);
});

test("nothing is listed when every version is released", () => {
  assert.deepEqual(findUnreleasedTags({ plugins: [{ name: "a", version: "1.0.0" }], skills: [], existingTags: new Set(["a-v1.0.0"]) }), []);
});

test("the script reads this repository and exits 0", () => {
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "find-unreleased.mjs")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  for (const line of result.stdout.split("\n").filter(Boolean)) assert.match(line, /^(skill-)?[a-z0-9-]+-v\d+\.\d+\.\d+/);
});
