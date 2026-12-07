import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";

test("every relative Markdown link and anchor in the repository resolves", () => {
  const result = spawnSync(process.execPath, [join(REPO_ROOT, "scripts", "check-docs-links.mjs")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});
