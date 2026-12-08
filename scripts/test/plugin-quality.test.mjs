import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";
import {
  applyBaseline, findCapabilityTestProblems, findDangerousCodeLines, findDependencyPinningProblems, findExperimentalVersionProblems, findManifestProblems, findSecretLines, findStableVersionProblems,
} from "../lib/plugin-quality.mjs";

const goodNode = { kind: "demo.list_items", title: "List items", description: "List the items of the account", config_schema: { type: "object" } };
const goodManifest = () => ({
  name: "demo", version: "1.0.0", description: "Demo: list items of the account", license: "Apache-2.0", runtime: "process",
  permissions: { network: true }, min_graphrt_version: "0.7.0", nodes: [{ ...goodNode }],
});

test("a complete manifest passes", () => {
  assert.deepEqual(findManifestProblems(goodManifest(), "demo"), []);
});

test("versions must be SemVer, pre-releases allowed", () => {
  for (const version of ["1.0", "v1.0.0", "01.0.0", "1.0.0.0", ""]) {
    assert.match(findManifestProblems({ ...goodManifest(), version }, "demo").join(), /not valid SemVer/, version);
  }
  for (const version of ["0.2.0", "1.0.0", "1.3.0-beta.1", "2.0.0-rc.2"]) assert.deepEqual(findManifestProblems({ ...goodManifest(), version }, "demo"), [], version);
});

test("min_graphrt_version refuses 1.0.0, pre-release and 0.0.x placeholders", () => {
  for (const minimum of ["1.0.0", "1.0.0-rc.1", "0.0.1", "0.9", 7]) {
    assert.ok(findManifestProblems({ ...goodManifest(), min_graphrt_version: minimum }, "demo").some((problem) => problem.includes("min_graphrt_version")), String(minimum));
  }
  assert.deepEqual(findManifestProblems({ ...goodManifest(), min_graphrt_version: undefined }, "demo"), []);
});

test("required manifest fields and node fields are enforced", () => {
  const broken = { ...goodManifest(), name: "other", description: "short", license: "", permissions: null, nodes: [{ kind: "other.x", title: "", description: "", config_schema: {} }] };
  const text = findManifestProblems(broken, "demo").join("\n");
  for (const expected of ["must equal the directory name", "description is missing", "license is missing", "permissions must be an object", "title is missing", "description is missing or too short", "config_schema"]) {
    assert.match(text, new RegExp(expected));
  }
  assert.match(findManifestProblems({ ...goodManifest(), nodes: [goodNode, goodNode] }, "demo").join(), /listed twice/);
  assert.match(findManifestProblems({ ...goodManifest(), nodes: [] }, "demo").join(), /at least one capability/);
  assert.deepEqual(findManifestProblems({ ...goodManifest(), nodes: [], templates: [{ id: "a" }] }, "demo"), []);
});

test("every capability needs a test, or the shared contract tests", () => {
  const manifest = { ...goodManifest(), nodes: [goodNode, { ...goodNode, kind: "demo.get_item" }] };
  assert.deepEqual(findCapabilityTestProblems(manifest, ""), ["the plugin has no tests"]);
  assert.match(findCapabilityTestProblems(manifest, "run('demo.list_items'); run('list_items')")[0], /demo\.get_item/);
  assert.deepEqual(findCapabilityTestProblems(manifest, "demo.list_items demo.get_item"), []);
  assert.deepEqual(findCapabilityTestProblems(manifest, "describeRestPluginContract(definition, {})"), []);
});

test("npm dependencies must be exact versions", () => {
  assert.deepEqual(findDependencyPinningProblems({ dependencies: { a: "1.2.3", b: "2.0.0-rc.1" } }), []);
  assert.equal(findDependencyPinningProblems({ dependencies: { a: "^1.2.3" }, devDependencies: { b: "latest" } }).length, 2);
});

test("eval, new Function and shell: true are found, page.$eval is not", () => {
  assert.deepEqual(findDangerousCodeLines("a();\neval(x);\nconst f = new Function('a');\nspawn(c, { shell: true });\npage.$eval(s, fn);\nobj.eval(1);"), [2, 3, 4]);
});

test("credential-looking text is found, documentation keys are not", () => {
  const github = `token = "ghp_${"a".repeat(36)}"`;
  assert.deepEqual(findSecretLines(github).map((hit) => hit.label), ["GitHub token"]);
  assert.equal(findSecretLines(`const k = "AKIA${"B".repeat(16)}";`)[0].label, "AWS access key id");
  assert.equal(findSecretLines("const k = 'AKIAIOSFODNN7EXAMPLE';").length, 0);
  assert.equal(findSecretLines(`-----BEGIN PRIVATE KEY-----\n${"A".repeat(60)}`).length, 0, "the header alone on its line is not a key");
  assert.equal(findSecretLines(`x = "-----BEGIN PRIVATE KEY-----${"A".repeat(60)}"`).length, 1);
});

test("the baseline allows listed violations and fails stale or missing ones", () => {
  const results = { a: { manifest: ["bad"], secrets: [] }, b: { manifest: [], secrets: ["leak"] }, c: { manifest: [], secrets: [] } };
  assert.deepEqual(applyBaseline(results, { manifest: { a: "old plugin" } }, ["a", "b", "c"]), ["b: secrets: leak"]);
  assert.match(applyBaseline(results, { manifest: { c: "fixed" } }, ["a", "b", "c"]).join("\n"), /c.*now passes; remove it/);
  assert.match(applyBaseline(results, { manifest: { a: "" } }, ["a", "b", "c"]).join("\n"), /needs a reason/);
  assert.match(applyBaseline(results, { secrets: { b: "x" } }, ["a", "b", "c"]).join("\n"), /not a baselined rule/);
  assert.deepEqual(applyBaseline({ a: { manifest: [] } }, { "npm-audit": { a: "reviewed" } }, ["a"]), []);
});

test("every GitHub Action in the workflows is pinned to a commit SHA", () => {
  const directory = join(REPO_ROOT, ".github", "workflows");
  for (const fileName of readdirSync(directory).filter((name) => name.endsWith(".yml"))) {
    const text = readFileSync(join(directory, fileName), "utf8");
    for (const [, reference] of text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)) {
      if (reference.startsWith("./")) continue;
      assert.match(reference, /@[0-9a-f]{40}$/, `${fileName}: \`${reference}\` is not pinned to a full commit SHA`);
    }
    assert.match(text, /^permissions:/m, `${fileName} sets no top-level permissions (least privilege)`);
    assert.doesNotMatch(text, /pull_request_target/, `${fileName} must not use pull_request_target`);
  }
});

test("workflow run steps never interpolate pull-request or input text into shell code", () => {
  const directory = join(REPO_ROOT, ".github", "workflows");
  for (const fileName of readdirSync(directory).filter((name) => name.endsWith(".yml"))) {
    const text = readFileSync(join(directory, fileName), "utf8");
    // A `run: |` block: from the `run:` line to the next line indented no deeper than it.
    for (const match of text.matchAll(/^(\s*)run:\s*(?:\|[-+]?)?\s*\n?((?:\1\s+.*\n?|\s*\n)*)/gm)) {
      const body = match[2];
      assert.doesNotMatch(body, /\$\{\{\s*(?:github\.event\.(?:pull_request|issue|comment|head_commit|commits)|github\.head_ref|inputs\.)/, `${fileName}: a run step interpolates untrusted text; pass it through env`);
    }
  }
});

test("a production version of an experimental plugin is refused, a beta of it is fine", () => {
  const experimental = { status: "experimental", reason: "scraping" };
  assert.match(findStableVersionProblems({ version: "1.0.0" }, experimental)[0], /production release.*experimental/);
  assert.deepEqual(findStableVersionProblems({ version: "1.0.0-beta.1" }, experimental), []);
  assert.deepEqual(findStableVersionProblems({ version: "0.4.0" }, experimental), []);
  assert.deepEqual(findStableVersionProblems({ version: "1.2.0" }, { status: "beta" }), []);
  assert.deepEqual(findStableVersionProblems({ version: "1.2.0" }, undefined), []);
});

test("an experimental plugin needs a pre-release version", () => {
  const experimental = { status: "experimental" };
  assert.match(findExperimentalVersionProblems({ version: "0.2.1" }, experimental)[0], /needs a pre-release suffix/);
  assert.deepEqual(findExperimentalVersionProblems({ version: "0.2.2-experimental.1" }, experimental), []);
  assert.deepEqual(findExperimentalVersionProblems({ version: "0.2.1" }, { status: "beta" }), []);
  assert.deepEqual(findExperimentalVersionProblems({ version: "0.2.1" }, undefined), []);
});
