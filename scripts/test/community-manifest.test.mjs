import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { findCommunityTextProblems } from "../lib/community-manifest.mjs";
import { listPluginNames } from "../lib/plugin-package.mjs";
import { REPO_ROOT } from "../plugins.mjs";

/** The permission problems of a manifest that has nothing else to complain about. */
function permissionProblems(permissions) {
  return findCommunityTextProblems("acme", { description: "Acme", nodes: [], tools: [], permissions }, null);
}

test("community sandbox permissions in the forms Desktop reads pass", () => {
  assert.deepEqual(permissionProblems({
    network: true, secrets: false, env: ["ACME_KEY"], secret_names: ["ACME_KEY"], domains: ["api.acme.com", "*.cdn.acme.com", "db.acme.com:5432"],
    fs: { read: ["${GRAPHRT_PLUGIN_ACME__UPLOAD_DIR}"], write: [] }, exec: false,
  }), []);
  assert.deepEqual(permissionProblems({ exec: true, fs: { read: ["/data"] } }), []);
  assert.deepEqual(permissionProblems({ exec: ["git", "ffmpeg"], fs: {} }), []);
  // Checked even without `env`, which used to end the check.
  assert.deepEqual(permissionProblems({ network: true, domains: "api.acme.com" }), ["permissions.domains must be a list of at most 64 strings"]);
});

test("community sandbox permissions that would break the catalog or mislead the reviewer are refused", () => {
  const refused = [
    [{ domains: "api.acme.com" }, /permissions\.domains must be a list/],
    [{ domains: null }, /permissions\.domains must be a list/],
    [{ domains: Array.from({ length: 65 }, (_, index) => `h${index}.acme.com`) }, /at most 64/],
    [{ domains: [""] }, /permissions\.domains\[0\] must be a non-empty string/],
    [{ domains: ["api.acme.com", 7] }, /permissions\.domains\[1\] must be a non-empty string/],
    [{ domains: ["api.acme.com\u200b"] }, /permissions\.domains\[0\] holds control, format/],
    [{ domains: ["\u202emoc.emca.ipa"] }, /permissions\.domains\[0\] holds control, format/],
    [{ domains: [`${"a".repeat(513)}.com`] }, /longer than 512/],
    [{ secret_names: null }, /permissions\.secret_names must be a list/],
    [{ secret_names: ["KEY<script>"] }, /permissions\.secret_names\[0\] holds control, format/],
    [{ fs: null }, /permissions\.fs must be an object/],
    [{ fs: ["/data"] }, /permissions\.fs must be an object/],
    [{ fs: { read: "/data" } }, /permissions\.fs\.read must be a list/],
    [{ fs: { write: [null] } }, /permissions\.fs\.write\[0\] must be a non-empty string/],
    [{ fs: { read: [], execute: [] } }, /permissions\.fs has an unknown key `execute`/],
    [{ exec: null }, /permissions\.exec must be true, false or a list/],
    [{ exec: "git" }, /permissions\.exec must be true, false or a list/],
    [{ exec: [""] }, /permissions\.exec\[0\] must be a non-empty string/],
    [{ exec: ["git\n--evil"] }, /permissions\.exec\[0\] holds control, format/],
  ];
  for (const [permissions, expected] of refused) {
    const problems = permissionProblems(permissions);
    assert.ok(problems.some((problem) => expected.test(problem)), `${JSON.stringify(permissions)}: ${JSON.stringify(problems)}`);
  }
});

test("no manifest in the repo is refused by the community permission rules", () => {
  const manifestPaths = [
    ...listPluginNames().map((pluginName) => join(REPO_ROOT, pluginName, "graphrt-plugin.json")),
    ...["currency-rates", "open-meteo", "supabase", "supabase-rpc", "web-search", "wikipedia"].map((name) => join(REPO_ROOT, "wasm", name, "graphrt-plugin.json")),
  ].filter((manifestPath) => existsSync(manifestPath));
  const refused = manifestPaths.flatMap((manifestPath) => {
    const { permissions } = JSON.parse(readFileSync(manifestPath, "utf8"));
    return permissionProblems(permissions).map((problem) => `${manifestPath}: ${problem}`);
  });
  assert.ok(manifestPaths.length > 179);
  assert.deepEqual(refused, []);
});
