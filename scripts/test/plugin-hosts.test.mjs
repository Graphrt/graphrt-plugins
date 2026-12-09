import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";
import { assembleCatalogEntry, buildCatalogEntry, listPluginNames } from "../lib/plugin-package.mjs";
import { buildCatalogV2Entry, renderPluginDetail, buildPluginDetail } from "../lib/catalog-v2.mjs";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { findPluginHostProblems, pluginHostFields, readPluginHosts } from "../lib/plugin-hosts.mjs";

const tarball = { sha256: "f".repeat(64), sizeBytes: 123 };
const entry = (reason) => ({ desktop_only: true, reason });

function repoManifest(pluginName) {
  return JSON.parse(readFileSync(join(REPO_ROOT, pluginName, "graphrt-plugin.json"), "utf8"));
}

test("a listed plugin is marked desktop only with its reason, an unlisted one is not", () => {
  const hosts = { "local-files": entry("Needs your files.") };
  assert.deepEqual(pluginHostFields("local-files", hosts), { desktop_only: true, desktop_only_reason: "Needs your files." });
  assert.deepEqual(pluginHostFields("open-meteo", hosts), {});
  assert.deepEqual(pluginHostFields("open-meteo", {}), {});
  assert.deepEqual(pluginHostFields("constructor", {}), {}, "a name from Object.prototype is not a plugin");
});

test("the file's problems are named per plugin", () => {
  assert.deepEqual(findPluginHostProblems({ "local-files": entry("Needs your files.") }, ["local-files", "open-meteo"]), []);
  assert.deepEqual(findPluginHostProblems([], ["a"]), ["the file must be an object of plugin names"]);
  const problems = findPluginHostProblems({
    ghost: entry("x"),
    "open-meteo": { desktop_only: false, reason: " ", owner: "me" },
    bmkg: entry("Long; with a semicolon."),
    bps: entry(`${"x".repeat(161)}`),
    qdrant: "yes",
  }, ["open-meteo", "bmkg", "bps", "qdrant"]);
  assert.deepEqual(problems, [
    "ghost: no such plugin directory",
    "open-meteo: unknown field `owner`",
    "open-meteo: `desktop_only` must be true (leave the plugin out to run everywhere)",
    "open-meteo: `reason` must say in plain words why it needs this computer",
    "bmkg: `reason` is shown to people: no semicolons or arrows",
    "bps: `reason` is longer than 160 characters",
    "qdrant: the entry must be an object",
  ]);
});

test("plugin-hosts.json is valid for this repo and names the plugins that need the local machine", () => {
  const hosts = readPluginHosts();
  assert.deepEqual(findPluginHostProblems(hosts, listPluginNames()), []);
  for (const name of ["local-files", "meeting-notes", "file-watcher", "whatsapp-web", "computer-control", "shell-exec", "macos-notifications"]) {
    assert.equal(hosts[name]?.desktop_only, true, `${name} needs this computer`);
  }
  for (const name of ["whatsapp-api", "slack", "open-meteo", "postgres", "web-browser", "google-maps-scraper", "ollama"]) assert.ok(!Object.hasOwn(hosts, name), `${name} runs on a server`);
});

test("catalog entries carry the mark in v1 and v2, and only for a listed plugin", () => {
  const localEntry = buildCatalogEntry(repoManifest("local-files"), tarball);
  assert.equal(localEntry.desktop_only, true);
  assert.match(localEntry.desktop_only_reason, /your own computer/);
  const detail = renderPluginDetail(buildPluginDetail(repoManifest("local-files")));
  const v2 = buildCatalogV2Entry(localEntry, detail);
  assert.equal(v2.desktop_only, true);
  assert.equal(v2.desktop_only_reason, localEntry.desktop_only_reason);

  const plain = buildCatalogEntry(repoManifest("open-meteo"), tarball);
  assert.ok(!Object.hasOwn(plain, "desktop_only") && !Object.hasOwn(plain, "desktop_only_reason"));
});

test("a community entry never gets the mark from this repo", () => {
  const listing = {
    displayName: "Local Files", iconAssetName: "icon-x-0123456789ab.svg", tarballUrl: "https://example.invalid/x.tar.gz", needsBrowser: false,
    statusEntry: { status: "beta", reason: "r", tos_risk: "none" }, source: "community", publisher: "Acme", repositoryUrl: "https://github.com/acme/x",
    readmeUrl: "https://github.com/acme/x/blob/v1.0.0/README.md",
  };
  const community = assembleCatalogEntry({ ...repoManifest("open-meteo"), name: "local-files" }, tarball, listing);
  assert.ok(!Object.hasOwn(community, "desktop_only"));
});

test("a missing plugin-hosts.json fails with a clear message instead of marking nothing", () => {
  const directory = mkdtempSync(join(tmpdir(), "plugin-hosts-"));
  assert.throws(() => readPluginHosts(join(directory, "plugin-hosts.json")), /plugin-hosts\.json is missing.*mark no plugin as Desktop only/);
  const emptyFile = join(directory, "empty.json");
  writeFileSync(emptyFile, "{}\n");
  assert.deepEqual(readPluginHosts(emptyFile), {}, "an empty object is a valid file");
});
