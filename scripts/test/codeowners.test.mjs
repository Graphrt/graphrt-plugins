import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";

const OWNER = "@bima-catalystlabs";

/** The rules of a CODEOWNERS text, in order: `{pattern, owners}`. */
export function parseCodeowners(text) {
  return text.split("\n").map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#")).map((line) => {
    const [pattern, ...owners] = line.split(/\s+/);
    return { pattern, owners };
  });
}

/** A gitignore-style pattern as GitHub reads it in CODEOWNERS (the subset used here: `/`, a trailing `/`, `*`, `**`). */
function patternToRegExp(pattern) {
  const anchored = pattern.startsWith("/") || pattern.slice(0, -1).includes("/");
  const directory = pattern.endsWith("/");
  let source = pattern.replace(/^\//, "").replace(/\/$/, "");
  source = source.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\?/g, "[^/]").replace(/\*\*\//g, "\u0000").replace(/\*\*/g, "\u0001").replace(/\*/g, "[^/]*").replace(/\u0000/g, "(?:.*/)?").replace(/\u0001/g, ".*");
  return new RegExp(`^${anchored ? "" : "(?:.*/)?"}${source}${directory ? "/.*" : "(?:/.*)?"}$`);
}

/** The owners of a path: the last rule that matches it wins. */
export function ownersOf(rules, path) {
  let owners = [];
  for (const rule of rules) if (patternToRegExp(rule.pattern).test(path)) owners = rule.owners;
  return owners;
}

/** Files of `files` that `rules` do not give to OWNER. */
export function uncovered(rules, files) {
  return files.filter((file) => !ownersOf(rules, file).includes(OWNER));
}

const IMPORT = /(?:from\s+|import\s*\(\s*|import\s+)["'](\.[^"']+)["']/g;
// Code and keys only: a data file a script reads (plugin-status.json) is not code the job runs.
const JOINED = /join\(\s*(?:REPO_ROOT|root)\s*,\s*"([^"]+\.(?:mjs|sh|pub))"/g;

/** The files a script reaches by static import (and `join(REPO_ROOT, "x.mjs")`), the script included. */
export function closureOf(entries, root = REPO_ROOT) {
  const seen = new Set();
  const visit = (file) => {
    const absolute = resolve(root, file);
    if (seen.has(absolute) || !existsSync(absolute)) return;
    seen.add(absolute);
    if (!/\.(mjs|js)$/.test(absolute)) return;
    const text = readFileSync(absolute, "utf8");
    for (const match of text.matchAll(IMPORT)) visit(join(dirname(absolute), match[1]));
    for (const match of text.matchAll(JOINED)) visit(join(root, match[1]));
  };
  entries.forEach(visit);
  // CODEOWNERS and the workflows write paths with `/`, on every system.
  return [...seen].map((file) => relative(root, file).split(sep).join("/")).sort();
}

/** The workflows that hold a credential: OIDC to AWS, a secret, or the environment that has the signing key. */
export function credentialedWorkflows(root = REPO_ROOT) {
  const directory = join(root, ".github", "workflows");
  return readdirSync(directory).filter((name) => name.endsWith(".yml")).filter((name) => /id-token:\s*write|secrets\.|^\s*environment:/m.test(readFileSync(join(directory, name), "utf8")));
}

/** The files a workflow runs directly: `node <file>`, `scripts/<x>.sh`, `npm run <script>` (expanded), and the tests `node --test scripts/test/*.test.mjs`. */
export function entriesOfWorkflow(text, root = REPO_ROOT) {
  const entries = new Set();
  const packageScripts = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).scripts ?? {};
  const fromCommand = (command) => {
    for (const match of command.matchAll(/node\s+(?:--[a-z-]+\s+)*((?:scripts|wasm)\/[\w./*-]+\.mjs)/g)) {
      if (match[1].includes("*")) {
        const directory = dirname(match[1]);
        for (const name of readdirSync(join(root, directory)).filter((file) => file.endsWith(".mjs") && new RegExp(`^${basenamePattern(match[1])}$`).test(file))) entries.add(`${directory}/${name}`);
      } else entries.add(match[1]);
    }
    for (const match of command.matchAll(/(scripts\/[\w./-]+\.sh)/g)) entries.add(match[1]);
  };
  for (const match of text.matchAll(/npm run ([\w:-]+)/g)) fromCommand(packageScripts[match[1]] ?? "");
  fromCommand(text);
  return [...entries].sort();
}

const basenamePattern = (glob) => glob.slice(glob.lastIndexOf("/") + 1).replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*");

const rules = parseCodeowners(readFileSync(join(REPO_ROOT, ".github", "CODEOWNERS"), "utf8"));

test("the matcher reads CODEOWNERS the way GitHub does: anchored paths, directories, the last match wins", () => {
  const sample = parseCodeowners("# comment\n/a/ @x\n/a/b.txt @y\n*.md @z\n/docs/**/*.json @w\n");
  assert.deepEqual(ownersOf(sample, "a/c.txt"), ["@x"]);
  assert.deepEqual(ownersOf(sample, "a/b.txt"), ["@y"]);
  assert.deepEqual(ownersOf(sample, "a/deep/dir/file.js"), ["@x"]);
  assert.deepEqual(ownersOf(sample, "b/a/c.txt"), [], "an anchored directory is not a directory anywhere");
  assert.deepEqual(ownersOf(sample, "x/y/README.md"), ["@z"]);
  assert.deepEqual(ownersOf(sample, "docs/a/b/c.json"), ["@w"]);
  assert.deepEqual(ownersOf(sample, "other.txt"), []);
});

test("every script the credentialed workflows run, and everything those scripts import, is a path of the owner", () => {
  const workflows = credentialedWorkflows();
  assert.deepEqual(workflows.filter((name) => ["release.yml", "marketplace-submissions.yml", "marketplace-stats.yml"].includes(name)).sort(), ["marketplace-stats.yml", "marketplace-submissions.yml", "release.yml"]);
  const entries = [...new Set(workflows.flatMap((name) => entriesOfWorkflow(readFileSync(join(REPO_ROOT, ".github", "workflows", name), "utf8"))))];
  // The things the release job is known to run (a guard on the derivation itself: if it finds less than this, it reads the workflows wrongly).
  for (const known of ["scripts/publish-plugins.mjs", "scripts/marketplace-publish.mjs", "scripts/marketplace-submissions.mjs", "scripts/marketplace-stats.mjs", "scripts/check-marketplace-state.mjs", "scripts/install-plugin-dependencies.sh", "scripts/test/marketplace-state.test.mjs", "wasm/crates/rest-kit/export-spec.mjs"]) {
    assert.ok(entries.includes(known), `the derivation does not find ${known} among what the workflows run`);
  }
  const files = closureOf(entries);
  const missing = uncovered(rules, files);
  assert.deepEqual(missing, [], `these files are run or imported by a credentialed workflow and are not owned by ${OWNER} in .github/CODEOWNERS`);
  assert.ok(files.includes("catalog-signing.pub"), "the public key the signing code reads is among the files");
});

test("a script that a credentialed workflow runs and CODEOWNERS leaves out is reported", () => {
  const without = parseCodeowners("/.github/workflows/ @bima-catalystlabs\n/scripts/lib/ @bima-catalystlabs\n");
  assert.ok(uncovered(without, ["scripts/publish-plugins.mjs", "scripts/lib/marketplace-state.mjs"]).includes("scripts/publish-plugins.mjs"));
  assert.deepEqual(uncovered(without, ["scripts/lib/marketplace-state.mjs"]), []);
});

test("the paths the owner named are owned, and what is left out on purpose is not", () => {
  for (const owned of [".github/workflows/release.yml", ".github/workflows/marketplace-yank.yml", ".github/CODEOWNERS", "scripts/lib/scan-gate.mjs", "scripts/lib/scan-report.mjs", "scripts/lib/scan-compare.mjs", "scripts/marketplace-submissions.mjs", "scripts/install-graphrt-cli.mjs", "scripts/lib/marketplace-state.mjs", "scripts/publish-plugins.mjs", "scripts/lib/auto-yank.mjs", "scripts/check-auto-yank.mjs", "marketplace-state.json", "community-plugins.json", "submissions/acme-crm/1.0.0/plugin.mjs", "submissions/acme-crm/1.0.0/graphrt-plugin.json", "quality-baseline.json", "plugin-capabilities.json", "plugin-scan-cli.json", "yank-suppressions.json", "catalog-signing.pub", "catalog-signing-previous.pub"]) {
    assert.deepEqual(ownersOf(rules, owned), [OWNER], owned);
  }
  const pluginFolder = readdirSync(REPO_ROOT, { withFileTypes: true }).find((entry) => entry.isDirectory() && existsSync(join(REPO_ROOT, entry.name, "graphrt-plugin.json")));
  for (const free of [`${pluginFolder.name}/plugin.mjs`, `${pluginFolder.name}/graphrt-plugin.json`, "marketplace-auto-yanks.json", "community-auto-updates.json", "docs/plugin-scan.md", "plugin-names.json", "plugin-status.json", "README.md"]) {
    assert.deepEqual(ownersOf(rules, free), [], `${free} is not locked`);
  }
});

test("every rule names the owner and nobody else", () => {
  for (const rule of rules) assert.deepEqual(rule.owners, [OWNER], rule.pattern);
});
