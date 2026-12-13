import { test } from "node:test";
import { createHash } from "node:crypto";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  LEGACY_MAX_CATALOG_BYTES, MAX_CATALOG_BYTES, pruneDependencyExtras, renderCatalogText, renderCatalogTextWithinLimit,
  assertAllowedPath, buildCatalog, buildCatalogEntry, describeTarballBytes, extractCatalogWarning, findCatalogRegressions, formatSha256Sums,
  entrypointOf, isMcpPreset, isPinnedPath, releaseTagFor, sha256Hex, tarballNameFor, withChecksums,
} from "../lib/plugin-package.mjs";
import { extractReadmeWarnings } from "../lib/release-notes.mjs";
import { readPluginStatuses } from "../lib/plugin-status.mjs";
import { createTarGz } from "../lib/tar-archive.mjs";
import { readRepositoryWasmRuntimes, readWasmRuntimes } from "../lib/plugin-runtimes.mjs";
import { REPO_ROOT } from "../plugins.mjs";

const sampleManifest = {
  name: "meta-api",
  version: "0.1.0",
  description: "Meta Graph API",
  runtime: "process",
  command: "node",
  args: ["plugin.mjs"],
  permissions: { network: true, secrets: true, env: ["META_ACCESS_TOKEN"] },
  nodes: [{ kind: "meta-api.get_page", title: "Get page", description: "Reads a page", config_schema: {} }],
  tools: [{ name: "get_page", description: "Reads a page", parameters: {} }],
};

test("names tags and tarballs from the plugin name and version", () => {
  assert.equal(releaseTagFor("meta-api", "0.1.0"), "meta-api-v0.1.0");
  assert.equal(tarballNameFor("meta-api", "0.1.0"), "meta-api-0.1.0.tar.gz");
});

test("pins code and JSON outside node_modules, never the manifest itself", () => {
  assert.equal(isPinnedPath("plugin.mjs"), true);
  assert.equal(isPinnedPath("lib/shared/operations.mjs"), true);
  assert.equal(isPinnedPath("package-lock.json"), true);
  assert.equal(isPinnedPath("graphrt-plugin.json"), false);
  assert.equal(isPinnedPath("README.md"), false);
  assert.equal(isPinnedPath("node_modules/playwright/index.js"), false);
  // Python plugins: their code and the lockfile their environment installs from.
  assert.equal(isPinnedPath("plugin.py"), true);
  assert.equal(isPinnedPath("requirements.txt"), true);
  assert.equal(isPinnedPath("requirements.in"), false);
});

test("the entrypoint is the first file the manifest args name", () => {
  assert.equal(entrypointOf({ args: ["plugin.mjs"] }), "plugin.mjs");
  assert.equal(entrypointOf({ command: "python", args: ["-u", "plugin.py"] }), "plugin.py");
  assert.equal(entrypointOf({ args: ["./main.py"] }), "main.py");
  assert.equal(entrypointOf({}), "plugin.mjs");
  const python = { ...sampleManifest, command: "python", args: ["-u", "plugin.py"] };
  assert.deepEqual(withChecksums(python, { "plugin.py": "ab" }).checksums, { "plugin.py": "ab" });
  assert.throws(() => withChecksums(python, { "plugin.mjs": "ab" }), /entrypoint plugin.py must be pinned/);
});

test("refuses secrets, caches, profiles and session data", () => {
  for (const forbiddenPath of [".env", "lib/.env.local", ".claude/settings.json", "node_modules/.cache/x", "profile/Default/Cookies", "key.pem"]) {
    assert.throws(() => assertAllowedPath(forbiddenPath), /refusing to ship/, forbiddenPath);
  }
  assert.doesNotThrow(() => assertAllowedPath("lib/profile-lock.mjs"));
  assert.doesNotThrow(() => assertAllowedPath("node_modules/playwright-core/lib/server/environment.js"));
});

test("adds checksums before nodes and requires the entrypoint", () => {
  const released = withChecksums(sampleManifest, { "plugin.mjs": "ab" });
  assert.deepEqual(Object.keys(released).indexOf("checksums") + 1, Object.keys(released).indexOf("nodes"));
  assert.throws(() => withChecksums(sampleManifest, { "lib/a.mjs": "ab" }), /entrypoint plugin.mjs must be pinned/);
});

test("builds a catalog entry with download and readme URLs", () => {
  const entry = buildCatalogEntry(sampleManifest, { sha256: "f".repeat(64), sizeBytes: 123 });
  assert.equal(entry.tarball_url, "https://github.com/Graphrt/graphrt-plugins/releases/download/meta-api-v0.1.0/meta-api-0.1.0.tar.gz");
  assert.equal(entry.readme_url, "https://github.com/Graphrt/graphrt-plugins/blob/meta-api-v0.1.0/meta-api/README.md");
  assert.deepEqual(entry.permissions, { network: true, secrets: true, env: ["META_ACCESS_TOKEN"] });
  assert.deepEqual(entry.nodes, [{ kind: "meta-api.get_page", title: "Get page", description: "Reads a page", config_schema: {} }]);
  assert.equal(entry.operations_count, 1);
  assert.equal(entry.warning, null);
  assert.deepEqual(entry.tools, ["get_page"]);
  assert.equal(entry.needs_browser, false);
  assert.equal(entry.node, ">=20");
  assert.equal(entry.size_bytes, 123);
});

test("marks official entries with source official, publisher graphrt and this repo's tree URL", () => {
  const entry = buildCatalogEntry(sampleManifest, { sha256: "f".repeat(64), sizeBytes: 123 });
  assert.equal(entry.source, "official");
  assert.equal(entry.publisher, "graphrt");
  assert.equal(entry.repository_url, "https://github.com/Graphrt/graphrt-plugins/tree/meta-api-v0.1.0/meta-api");
});

test("carries the maturity status and ToS risk from plugin-status.json", () => {
  const pluginStatuses = { "meta-api": { status: "beta", reason: "Checked live with an invalid token only.", tos_risk: "low", tos_notes: "Spam rules." } };
  const entry = buildCatalogEntry(sampleManifest, { sha256: "0", sizeBytes: 1 }, pluginStatuses);
  assert.equal(entry.status, "beta");
  assert.equal(entry.status_reason, "Checked live with an invalid token only.");
  assert.equal(entry.tos_risk, "low");
  assert.equal(entry.display_name, "Facebook & Instagram");
  const repoEntry = buildCatalogEntry({ ...sampleManifest, name: "whatsapp-web", nodes: [] }, { sha256: "0", sizeBytes: 1 });
  assert.equal(repoEntry.status, "experimental");
  assert.equal(repoEntry.tos_risk, "high");
  assert.throws(() => buildCatalogEntry({ ...sampleManifest, name: "ghost" }, { sha256: "0", sizeBytes: 1 }), /ghost: no entry in plugin-status.json/);
});

test("carries the ToS notes of a medium or high risk, the warning a host shows before an install", () => {
  const statusOf = (tosRisk, tosNotes) => ({ "meta-api": { status: "experimental", reason: "Unofficial.", tos_risk: tosRisk, ...(tosNotes === undefined ? {} : { tos_notes: tosNotes }) } });
  const entryOf = (tosRisk, tosNotes) => buildCatalogEntry(sampleManifest, { sha256: "0", sizeBytes: 1 }, statusOf(tosRisk, tosNotes));
  assert.equal(entryOf("high", " Unofficial clients get numbers banned. ").tos_notes, "Unofficial clients get numbers banned.");
  assert.equal(entryOf("medium", "Rate limits apply.").tos_notes, "Rate limits apply.");
  // Nothing is shown for a low risk, so its notes stay out of the catalog.
  assert.equal(Object.hasOwn(entryOf("low", "Spam rules."), "tos_notes"), false);
  assert.equal(Object.hasOwn(entryOf("high", "  "), "tos_notes"), false);
  assert.equal(Object.hasOwn(entryOf("none"), "tos_notes"), false);
  const repoEntry = buildCatalogEntry({ ...sampleManifest, name: "whatsapp-web", nodes: [] }, { sha256: "0", sizeBytes: 1 });
  assert.match(repoEntry.tos_notes, /numbers banned/);
});

test("marks Playwright plugins as needing a browser", () => {
  const entry = buildCatalogEntry({ ...sampleManifest, name: "whatsapp-web", nodes: [] }, { sha256: "0", sizeBytes: 1 });
  assert.equal(entry.needs_browser, true);
});

test("browser-automation's catalog entry asks Desktop to install Chromium and carries its experimental label and ToS warning", () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "browser-automation", "graphrt-plugin.json"), "utf8"));
  const entry = buildCatalogEntry(manifest, { sha256: "0", sizeBytes: 1 });
  assert.equal(entry.needs_browser, true);
  assert.equal(entry.status, "experimental");
  assert.equal(entry.tos_risk, "medium");
  assert.match(entry.tos_notes, /terms/i);
  assert.match(manifest.version, /-experimental\.\d+$/);
  assert.match(manifest.min_graphrt_version, /^0\.\d+\.\d+$/);
});

test("sorts catalog plugins and uses an RFC 3339 timestamp", () => {
  const catalog = buildCatalog([{ name: "b" }, { name: "a" }], new Date("2026-11-18T10:00:00.123Z"));
  assert.equal(catalog.schema, 1);
  assert.equal(catalog.generated_at, "2026-11-18T10:00:00Z");
  assert.deepEqual(catalog.plugins.map((plugin) => plugin.name), ["a", "b"]);
});

test("formats SHA256SUMS like sha256sum", () => {
  assert.equal(formatSha256Sums([{ fileName: "b.tar.gz", sha256: "22" }, { fileName: "a.tar.gz", sha256: "11" }]), "11  a.tar.gz\n22  b.tar.gz\n");
});

test("extracts README warning blockquotes only", () => {
  const readme = "# x\n\n> **Warning:** do not\n> spam.\n\n> Just a quote\n\ntext\n";
  assert.deepEqual(extractReadmeWarnings(readme), ["> **Warning:** do not\n> spam."]);
});

test("copies each node's config_schema verbatim and its outputs when declared", () => {
  const configSchema = { type: "object", required: ["page_id"], properties: { page_id: { type: "string", description: "Page id" }, limit: { type: "integer", minimum: 1, default: 25 } } };
  const outputs = [{ name: "data", type: "any", description: "API result" }];
  const manifest = {
    ...sampleManifest,
    nodes: [
      { kind: "meta-api.get_page", title: "Get page", description: "Reads a page", category: "integration", config_schema: configSchema, outputs },
      { kind: "meta-api.ping", config_schema: { type: "object" } },
    ],
  };
  const entry = buildCatalogEntry(manifest, { sha256: "0", sizeBytes: 1 });
  assert.deepEqual(entry.nodes[0], { kind: "meta-api.get_page", title: "Get page", description: "Reads a page", config_schema: configSchema, outputs });
  assert.deepEqual(entry.nodes[1], { kind: "meta-api.ping", title: "meta-api.ping", description: "", config_schema: { type: "object" } });
  assert.equal("outputs" in entry.nodes[1], false);
  assert.equal(entry.operations_count, 2);
});

test("copies every real manifest's node schemas verbatim", () => {
  for (const pluginName of ["meta-api", "whatsapp-web", "google-maps-scraper"]) {
    const manifest = JSON.parse(readFileSync(join(REPO_ROOT, pluginName, "graphrt-plugin.json"), "utf8"));
    const entry = buildCatalogEntry(manifest, { sha256: "0", sizeBytes: 1 });
    assert.equal(entry.operations_count, manifest.nodes.length, pluginName);
    entry.nodes.forEach((catalogNode, index) => {
      assert.deepEqual(catalogNode.config_schema, manifest.nodes[index].config_schema, catalogNode.kind);
      assert.deepEqual(catalogNode.outputs, manifest.nodes[index].outputs, catalogNode.kind);
    });
  }
});

test("takes the first README warning blockquote as the catalog warning", () => {
  const readme = "# x\n\n> Just a quote\n\n> **Warning:** breaks the **Terms of Service**.\n> Keep `volumes` low.\n\n> **Warning:** second one\n";
  assert.equal(extractCatalogWarning(readme), "breaks the **Terms of Service**. Keep `volumes` low.");
  assert.equal(extractCatalogWarning("# x\n\n> Just a quote\n"), null);
  const entry = buildCatalogEntry(sampleManifest, { sha256: "0", sizeBytes: 1, readmeText: readme });
  assert.equal(entry.warning, "breaks the **Terms of Service**. Keep `volumes` low.");
});

test("finds a Terms of Service warning in every high-risk plugin README, and none in meta-api", () => {
  const readCatalogWarning = (pluginName) => extractCatalogWarning(readFileSync(join(REPO_ROOT, pluginName, "README.md"), "utf8"));
  assert.match(readCatalogWarning("whatsapp-web"), /^automating a personal WhatsApp account breaks WhatsApp's Terms of Service.*\*\*banned\*\*/);
  assert.match(readCatalogWarning("google-maps-scraper"), /Terms of Service.*google-maps-platform/);
  for (const pluginName of ["fonnte", "wablas"]) assert.match(readCatalogWarning(pluginName), /^unofficial: .*\*\*banned\*\*.*whatsapp-api/, pluginName);
  assert.match(readCatalogWarning("linkedin-api"), /automate posting/);
  const highRiskPlugins = Object.entries(readPluginStatuses()).filter(([, statusEntry]) => statusEntry.tos_risk === "high").map(([pluginName]) => pluginName);
  assert.deepEqual(highRiskPlugins.sort(), ["fonnte", "google-maps-scraper", "linkedin-api", "wablas", "whatsapp-web"]);
  for (const pluginName of highRiskPlugins) assert.match(readCatalogWarning(pluginName) ?? "", /[Tt]erms/, pluginName);
  assert.equal(readCatalogWarning("meta-api"), null);
});

test("describes a published tarball from its own bytes, keeping sha256 and size", () => {
  const manifest = { ...sampleManifest, checksums: { "plugin.mjs": "ab" } };
  const tarballBytes = createTarGz(
    [
      { path: "meta-api", type: "directory" },
      { path: "meta-api/graphrt-plugin.json", type: "file", content: Buffer.from(JSON.stringify(manifest)) },
      { path: "meta-api/README.md", type: "file", content: Buffer.from("# meta\n\n> **Warning:** careful.\n") },
      { path: "meta-api/lib/graphrt-plugin.json", type: "file", content: Buffer.from("{}") },
    ],
    { mtimeSeconds: 0 },
  );
  const published = describeTarballBytes("meta-api-0.1.0.tar.gz", tarballBytes);
  assert.equal(published.sha256, sha256Hex(tarballBytes));
  assert.equal(published.sizeBytes, tarballBytes.length);
  assert.deepEqual(published.manifest, manifest);
  const entry = buildCatalogEntry(published.manifest, published);
  assert.equal(entry.sha256, sha256Hex(tarballBytes));
  assert.equal(entry.size_bytes, tarballBytes.length);
  assert.equal(entry.warning, "careful.");
  assert.throws(() => describeTarballBytes("x.tar.gz", createTarGz([{ path: "x", type: "directory" }], { mtimeSeconds: 0 })), /no graphrt-plugin.json/);
});

test("flags rebuilt catalogs that drop plugins or change their tarballs", () => {
  const previousEntry = buildCatalogEntry(sampleManifest, { sha256: "a".repeat(64), sizeBytes: 10 });
  const previousCatalog = buildCatalog([previousEntry, { ...previousEntry, name: "x-api" }], new Date());
  const enrichedEntry = { ...previousEntry, warning: null, nodes: [] };
  assert.deepEqual(findCatalogRegressions(previousCatalog, [enrichedEntry, { ...previousEntry, name: "x-api" }]), []);
  assert.deepEqual(findCatalogRegressions(previousCatalog, [{ ...enrichedEntry, sha256: "b", size_bytes: 11 }]), [
    `meta-api: sha256 ${"a".repeat(64)} -> b`,
    "meta-api: size_bytes 10 -> 11",
    "x-api: missing from the rebuilt catalog",
  ]);
});

test("does not hold community entries to the previous catalog: they change through community-plugins.json", () => {
  const officialEntry = buildCatalogEntry(sampleManifest, { sha256: "a".repeat(64), sizeBytes: 10 });
  const communityEntry = { ...officialEntry, name: "acme-crm", version: "1.0.0", source: "community" };
  const previousCatalog = buildCatalog([officialEntry, communityEntry], new Date());
  assert.deepEqual(findCatalogRegressions(previousCatalog, [officialEntry]), [], "a removed community entry is no regression");
  assert.deepEqual(findCatalogRegressions(previousCatalog, [officialEntry, { ...communityEntry, version: "1.1.0" }]), []);
  const unlabelledEntry = { ...officialEntry, name: "x-api" };
  delete unlabelledEntry.source;
  assert.deepEqual(findCatalogRegressions(buildCatalog([unlabelledEntry], new Date()), []), ["x-api: missing from the rebuilt catalog"], "a missing source means official");
});

test("drops dependencies' own test folders, .bin and caches, but keeps their runtime files", () => {
  const nodeModules = mkdtempSync(join(tmpdir(), "prune-node-modules-"));
  const writeFile = (relativePath) => {
    mkdirSync(dirname(join(nodeModules, relativePath)), { recursive: true });
    writeFileSync(join(nodeModules, relativePath), "x");
  };
  try {
    for (const relativePath of [
      "ssh2/test/fixtures/https_cert.pem",
      "ssh2/tests/a.js",
      "ssh2/__tests__/b.js",
      "@scope/pkg/test/c.js",
      ".bin/ssh2",
      "ssh2/.cache/d",
      "ssh2/lib/client.js",
      "ssh2/lib/test/helper.js",
      "@scope/pkg/index.js",
    ]) writeFile(relativePath);
    pruneDependencyExtras(nodeModules);
    for (const removed of ["ssh2/test", "ssh2/tests", "ssh2/__tests__", "@scope/pkg/test", ".bin", "ssh2/.cache"]) {
      assert.equal(existsSync(join(nodeModules, removed)), false, removed);
    }
    // Only test folders at a package root go: a runtime "lib/test" folder is kept.
    for (const kept of ["ssh2/lib/client.js", "ssh2/lib/test/helper.js", "@scope/pkg/index.js"]) {
      assert.equal(existsSync(join(nodeModules, kept)), true, kept);
    }
  } finally {
    rmSync(nodeModules, { recursive: true, force: true });
  }
});

test("writes the catalog as compact JSON and refuses one the desktop app could not download", () => {
  const catalog = { schema: 1, plugins: [{ name: "a", nodes: [{ kind: "a.b" }] }] };
  assert.equal(renderCatalogText(catalog), '{"schema":1,"plugins":[{"name":"a","nodes":[{"kind":"a.b"}]}]}\n');
  // graphrt-builder-desktop refuses a larger index.json and silently keeps its saved copy: 16 MiB since 0.1.1,
  // 2 MiB in 0.1.0.
  assert.equal(MAX_CATALOG_BYTES, 16 * 1024 * 1024);
  assert.equal(LEGACY_MAX_CATALOG_BYTES, 2 * 1024 * 1024);
  const oversized = { schema: 1, plugins: [{ name: "a", description: "x".repeat(MAX_CATALOG_BYTES) }] };
  assert.throws(() => renderCatalogText(oversized), /index\.json is \d+ bytes; the desktop app accepts at most 16777216/);
  assert.equal(renderCatalogText({ schema: 1, plugins: [{ name: "a", description: "x".repeat(LEGACY_MAX_CATALOG_BYTES) }] }).length > LEGACY_MAX_CATALOG_BYTES, true);
});

test("the published index.json fits the released apps' 2 MiB: in full while it fits, else without node schemas", () => {
  const node = (index) => ({ kind: `a.op${index}`, title: "Op", description: "d", config_schema: { type: "object", properties: { text: { type: "string", description: "x".repeat(300) } } }, outputs: [{ name: "data", type: "any" }] });
  const small = { schema: 1, plugins: [{ name: "a", nodes: [node(0)] }] };
  assert.deepEqual(renderCatalogTextWithinLimit(small), { catalogText: renderCatalogText(small), withoutSchemas: false, fullSizeBytes: Buffer.byteLength(renderCatalogText(small)) });
  // A catalog between 2 MiB and 16 MiB: allowed in full, published without schemas so Desktop 0.1.0 loads it.
  const large = { schema: 1, plugins: [{ name: "a", nodes: Array.from({ length: 8000 }, (_, index) => node(index)) }] };
  const fullBytes = Buffer.byteLength(renderCatalogText(large));
  assert.ok(fullBytes > LEGACY_MAX_CATALOG_BYTES && fullBytes <= MAX_CATALOG_BYTES, String(fullBytes));
  const published = renderCatalogTextWithinLimit(large);
  assert.equal(published.withoutSchemas, true);
  assert.equal(published.fullSizeBytes, fullBytes);
  assert.ok(Buffer.byteLength(published.catalogText) <= LEGACY_MAX_CATALOG_BYTES);
  assert.deepEqual(JSON.parse(published.catalogText).plugins[0].nodes[1], { kind: "a.op1", title: "Op", description: "d" });
  // Even the stripped catalog must fit; publishing refuses rather than ship one the released apps drop.
  const huge = { schema: 1, plugins: [{ name: "a", nodes: Array.from({ length: 70000 }, (_, index) => ({ ...node(index), description: "y".repeat(30) })) }] };
  assert.throws(() => renderCatalogTextWithinLimit(huge), /the desktop app accepts at most 2097152/);
});

test("lists the WebAssembly builds of wasm/builds.json as runtimes, the Node.js plugin first", () => {
  const wasmRuntimes = readRepositoryWasmRuntimes("Graphrt/graphrt-plugins");
  const supabase = JSON.parse(readFileSync(join(REPO_ROOT, "supabase", "graphrt-plugin.json"), "utf8"));
  const entry = buildCatalogEntry(supabase, { sha256: "0", sizeBytes: 1 }, undefined, undefined, wasmRuntimes);
  assert.deepEqual(entry.runtimes.map((runtime) => [runtime.runtime, runtime.tool_mode]), [["process", undefined], ["wasm", "default"], ["wasm", "user_rpc"]]);
  assert.equal(entry.runtimes[0].default, true);
  const [, wasmDefault, wasmRpc] = entry.runtimes;
  assert.equal(wasmDefault.install, "graphrt plugin install https://github.com/Graphrt/graphrt-plugins --rev main --subdir wasm/supabase");
  assert.ok(!wasmDefault.tools.includes("download_object") && wasmDefault.tools.includes("upload_object"));
  assert.deepEqual(wasmRpc.tools, ["call_function"]);
  const moduleBytes = readFileSync(join(REPO_ROOT, "wasm", "supabase", "supabase.wasm"));
  assert.equal(wasmDefault.module_size_bytes, moduleBytes.length);
  assert.equal(wasmDefault.module_sha256, createHash("sha256").update(moduleBytes).digest("hex"));
  const plain = buildCatalogEntry(sampleManifest, { sha256: "0", sizeBytes: 1 }, undefined, undefined, wasmRuntimes);
  assert.equal("runtimes" in plain, false, "plugins without a build keep their entry as before");
});

test("refuses a wasm/builds.json entry whose manifest is not a wasm build of that plugin", () => {
  const repoRoot = mkdtempSync(join(tmpdir(), "wasm-builds-"));
  mkdirSync(join(repoRoot, "wasm", "x"), { recursive: true });
  writeFileSync(join(repoRoot, "wasm", "builds.json"), JSON.stringify({ supabase: [{ subdir: "wasm/x", tool_mode: "default" }] }));
  writeFileSync(join(repoRoot, "wasm", "x", "graphrt-plugin.json"), JSON.stringify({ name: "other", runtime: "wasm", module: "x.wasm" }));
  assert.throws(() => readWasmRuntimes(repoRoot, "o/r"), /must be a wasm manifest named supabase/);
});

const mcpPresetManifest = {
  name: "upwork",
  version: "1.0.0",
  description: "Upwork MCP server",
  runtime: "mcp",
  permissions: { network: true },
  mcp: { url: "https://mcp.upwork.com/mcp", auth: "oauth", approval: { default: "ask", read_only: ["find_*"] }, guide: "guide.md" },
};

test("an MCP preset pins its guide instead of plugin.mjs", () => {
  assert.equal(isMcpPreset(mcpPresetManifest), true);
  assert.equal(isMcpPreset(sampleManifest), false);
  assert.deepEqual(withChecksums(mcpPresetManifest, { "guide.md": "ab" }).checksums, { "guide.md": "ab" });
  assert.throws(() => withChecksums(mcpPresetManifest, { "README.md": "ab" }), /guide guide.md must be pinned/);
  assert.throws(() => withChecksums({ ...mcpPresetManifest, mcp: { url: "https://x" } }, {}), /must pin its files/);
});

test("an MCP preset's catalog entry names its server and needs no Node.js", () => {
  const entry = buildCatalogEntry(mcpPresetManifest, { sha256: "f".repeat(64), sizeBytes: 1 });
  assert.deepEqual(entry.mcp_server, { url: "https://mcp.upwork.com/mcp", auth: "oauth" });
  assert.equal(entry.node, null);
  assert.equal(entry.operations_count, 0);
  assert.deepEqual(entry.tools, []);
  assert.equal(buildCatalogEntry(sampleManifest, { sha256: "0", sizeBytes: 1 }).mcp_server, undefined, "other plugins carry no mcp_server");
});

test("the upwork preset in this repo is a valid MCP preset", () => {
  const manifest = JSON.parse(readFileSync(join(REPO_ROOT, "upwork", "graphrt-plugin.json"), "utf8"));
  assert.equal(manifest.runtime, "mcp");
  assert.equal(manifest.mcp.url, "https://mcp.upwork.com/mcp");
  assert.equal(manifest.mcp.auth, "oauth");
  assert.deepEqual(manifest.mcp.approval, { default: "ask", read_only: ["find_*", "get_*", "list_*", "search_*"] });
  assert.equal(existsSync(join(REPO_ROOT, "upwork", manifest.mcp.guide)), true);
  for (const file of ["LICENSE", "NOTICE", "README.md", "upstream/LICENSE"]) assert.equal(existsSync(join(REPO_ROOT, "upwork", file)), true, file);
  assert.equal(manifest.nodes, undefined);
  assert.equal(manifest.templates.length, 3);
  for (const template of manifest.templates) {
    assert.match(template.id, /^[a-z0-9-]{1,64}$/);
    assert.ok(template.prompt.length <= 4000 && template.description.length <= 400 && template.title.length <= 120, template.id);
  }
  const guide = readFileSync(join(REPO_ROOT, "upwork", manifest.mcp.guide), "utf8");
  assert.ok(Buffer.byteLength(guide) <= 32 * 1024, "hosts read at most 32 KiB");
  assert.match(guide, /\{server\}\/confirm_preview/);
  assert.doesNotMatch(guide, /\{server\}\/\*/, "the guide lists tools one by one, never {server}/*");
});

test("findCatalogRegressions leaves out withheld (yanked) versions and still flags other changes", () => {
  const entry = (name, version) => ({ name, version, sha256: "a", size_bytes: 1, tarball_url: `https://example.test/${name}-${version}` });
  const live = { plugins: [entry("a", "0.2.1"), entry("b", "1.0.0"), { ...entry("c", "0.1.0"), source: "community" }] };
  assert.equal(findCatalogRegressions(live, [entry("b", "1.0.0")]).length, 1, "a is missing without the withheld list");
  assert.deepEqual(findCatalogRegressions(live, [entry("b", "1.0.0")], { withheld: ["a@0.2.1"] }), []);
  assert.match(findCatalogRegressions(live, [entry("b", "1.0.1")], { withheld: ["a@0.2.1"] })[0], /b: version 1\.0\.0 -> 1\.0\.1/);
  assert.equal(findCatalogRegressions(live, [entry("b", "1.0.0")], { withheld: ["a@0.9.9"] }).length, 1, "only the exact name@version is withheld");
});
