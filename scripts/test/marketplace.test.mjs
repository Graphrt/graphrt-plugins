import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  HEAD_SCHEMA, RELEASE_STATEMENT_SCHEMA, buildHead, buildReleaseStatement, channelForVersion, compareHeadWithIndex, compareSemver,
  findStatementRegressions, headTrustedComment, marketplaceBaseUrl, moveEntryAssetsToBlobs, parseSignedDocument, refreshHead,
  renderHead, renderReleaseStatement, statementTrustedComment, writeMarketplaceFiles,
} from "../lib/marketplace.mjs";

const minisignAvailable = spawnSync("minisign", ["-v"], { encoding: "utf8" }).status === 0;
const skipWithoutMinisign = minisignAvailable ? false : "minisign is not installed";
const BASE = "https://plugins.example";
const NOW = new Date("2026-12-02T05:00:00.000Z");
const RELEASES = "https://github.com/Graphrt/graphrt-plugins/releases/download";

function sha256(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

function pluginEntry(name, version, { tarballSha = "a".repeat(64), platforms } = {}) {
  return {
    name, display_name: name, version, description: `${name} plugin`,
    icon_url: `${RELEASES}/catalog/icon-${name}-0123456789ab.svg`,
    tarball_url: `${RELEASES}/${name}-v${version}/${name}-${version}.tar.gz`, sha256: tarballSha, size_bytes: 10,
    ...(platforms ? { platforms } : {}),
    status: "beta", tos_risk: "none", source: "official", publisher: "graphrt",
    detail_url: `${RELEASES}/catalog/plugin-${name}-${version}.json`, detail_sha256: "d".repeat(64), detail_size_bytes: 5,
  };
}

function skillEntry(name, version) {
  return { name, display_name: name, version, description: "skill", tarball_url: `${RELEASES}/skill-${name}-v${version}/skill-${name}-${version}.tar.gz`, sha256: "e".repeat(64), size_bytes: 3, publisher: "graphrt" };
}

function render(kind, entry, publishedAt = NOW) {
  return renderReleaseStatement(buildReleaseStatement(kind, kind === "plugin" ? moveEntryAssetsToBlobs(entry, BASE) : entry, publishedAt));
}

function withScratchDirectory(action) {
  const directory = mkdtempSync(join(tmpdir(), "marketplace-test-"));
  try {
    return action(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("the base URL is plugins.graphrt.com unless GRAPHRT_MARKETPLACE_URL says otherwise", () => {
  assert.equal(marketplaceBaseUrl({}), "https://plugins.graphrt.com");
  assert.equal(marketplaceBaseUrl({ GRAPHRT_MARKETPLACE_URL: " https://staging.example/ " }), "https://staging.example");
});

test("pre-releases go to beta, everything else to stable; non-semver versions are refused", () => {
  assert.equal(channelForVersion("1.2.3"), "stable");
  assert.equal(channelForVersion("0.1.0"), "stable");
  assert.equal(channelForVersion("1.3.0-beta.1"), "beta");
  for (const bad of ["1.2", "v1.2.3", "01.2.3", "1.2.3 "]) assert.throws(() => channelForVersion(bad), /not a semver/);
});

test("semver ordering follows semver 2.0.0", () => {
  const sorted = ["1.0.0", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-beta.11", "1.0.0-beta.2", "1.0.0-beta", "0.9.10", "0.9.9", "1.0.0-rc.1"].sort(compareSemver);
  assert.deepEqual(sorted, ["0.9.9", "0.9.10", "1.0.0-alpha", "1.0.0-alpha.1", "1.0.0-beta", "1.0.0-beta.2", "1.0.0-beta.11", "1.0.0-rc.1", "1.0.0"]);
});

test("a statement is the index-v2 entry with its icon and detail file on the blobs", () => {
  const entry = pluginEntry("duckdb", "0.1.1");
  const rendered = render("plugin", entry);
  assert.equal(rendered.statement.schema, RELEASE_STATEMENT_SCHEMA);
  assert.deepEqual({ ...rendered.statement, entry: undefined }, { schema: RELEASE_STATEMENT_SCHEMA, kind: "plugin", name: "duckdb", version: "0.1.1", channel: "stable", published_at: "2026-12-02T05:00:00Z", entry: undefined });
  assert.equal(rendered.statement.entry.icon_url, `${BASE}/blobs/icons/icon-duckdb-0123456789ab.svg`);
  assert.equal(rendered.statement.entry.detail_url, `${BASE}/blobs/details/plugin-duckdb-0.1.1.json`);
  assert.equal(rendered.statement.entry.detail_sha256, entry.detail_sha256);
  assert.equal(rendered.statement.entry.tarball_url, entry.tarball_url, "tarballs stay on GitHub Releases (D4)");
  assert.equal(rendered.sha256, sha256(rendered.bytes));
  assert.equal(rendered.path, join("statements", "plugin", "duckdb", "0.1.1.json"));
  assert.equal(rendered.trustedComment, `graphrt release plugin duckdb@0.1.1 sha256=${rendered.sha256}`);
  assert.equal(JSON.parse(rendered.bytes.toString()).name, "duckdb");
});

test("names that are not plugin names cannot be listed", () => {
  for (const name of ["", "Bad", "../x", "a b", "x".repeat(65)]) {
    assert.throws(() => buildReleaseStatement("plugin", pluginEntry(name, "1.0.0"), NOW), /cannot be listed/);
  }
  assert.throws(() => buildReleaseStatement("theme", pluginEntry("x", "1.0.0"), NOW), /unknown statement kind/);
});

test("the head pins every statement, points channels at this run and carries earlier versions", () => {
  const first = buildHead([render("plugin", pluginEntry("a", "1.0.0")), render("skill", skillEntry("s", "1.0.0"))], { generatedAt: NOW });
  assert.equal(first.schema, HEAD_SCHEMA);
  assert.equal(first.seq, 1);
  assert.equal(first.expires_at, "2026-12-16T05:00:00Z", "14 days (D6)");
  assert.equal(first.plugins.a.stable, "1.0.0");
  assert.equal(first.plugins.a.beta, null);
  assert.deepEqual(Object.keys(first.skills), ["s"]);

  const beta = render("plugin", pluginEntry("a", "1.1.0-beta.1"));
  const second = buildHead([beta], { previousHead: first, generatedAt: NOW });
  assert.equal(second.seq, 2);
  assert.equal(second.plugins.a.beta, "1.1.0-beta.1");
  assert.equal(second.plugins.a.stable, "1.0.0", "the stable pointer stays while its version is pinned");
  assert.deepEqual(Object.keys(second.plugins.a.statements), ["1.0.0", "1.1.0-beta.1"]);
  assert.equal(second.plugins.a.statements["1.1.0-beta.1"], beta.sha256);
  assert.equal(second.skills.s, undefined, "a name this run does not list leaves the head");

  const stable = render("plugin", pluginEntry("a", "1.1.0"));
  const third = buildHead([stable], { previousHead: second, generatedAt: NOW });
  assert.equal(third.plugins.a.stable, "1.1.0");
  assert.deepEqual(Object.keys(third.plugins.a.statements), ["1.0.0", "1.1.0-beta.1", "1.1.0"]);
});

test("the head carries yanked and deprecated state and refuses two versions for one channel", () => {
  const first = buildHead([render("plugin", pluginEntry("a", "1.0.0"))], { generatedAt: NOW });
  first.plugins.a.yanked = { "1.0.0": "broken" };
  first.plugins.a.deprecated = "use b";
  const next = buildHead([render("plugin", pluginEntry("a", "1.0.1"))], { previousHead: first, generatedAt: NOW });
  assert.deepEqual(next.plugins.a.yanked, { "1.0.0": "broken" });
  assert.equal(next.plugins.a.deprecated, "use b");
  assert.throws(() => buildHead([render("plugin", pluginEntry("a", "1.0.0")), render("plugin", pluginEntry("a", "1.0.1"))], { generatedAt: NOW }), /two versions for channel stable/);
  assert.throws(() => buildHead([], { previousHead: { schema: 2 }, generatedAt: NOW }), /not a graphrt.head\/1/);
});

test("refreshing the head only moves seq and the times", () => {
  const head = buildHead([render("plugin", pluginEntry("a", "1.0.0"))], { generatedAt: NOW });
  const later = new Date("2026-12-09T05:00:00Z");
  const refreshed = refreshHead(head, { generatedAt: later });
  assert.deepEqual({ ...refreshed, seq: 0, generated_at: "", expires_at: "" }, { ...head, seq: 0, generated_at: "", expires_at: "" });
  assert.equal(refreshed.seq, 2);
  assert.equal(refreshed.expires_at, "2026-12-23T05:00:00Z");
});

test("a published version may never change its tarballs", () => {
  const before = buildReleaseStatement("plugin", pluginEntry("a", "1.0.0", { platforms: { "linux-x64": { sha256: "1".repeat(64) } } }), NOW);
  const same = buildReleaseStatement("plugin", { ...pluginEntry("a", "1.0.0", { platforms: { "linux-x64": { sha256: "1".repeat(64) } } }), status: "stable" }, NOW);
  assert.deepEqual(findStatementRegressions([before], [same]), [], "a listing change is allowed");
  const changed = buildReleaseStatement("plugin", pluginEntry("a", "1.0.0", { platforms: { "linux-x64": { sha256: "2".repeat(64) } } }), NOW);
  assert.match(findStatementRegressions([before], [changed])[0], /a@1\.0\.0 \(linux-x64\)/);
  const newVersion = buildReleaseStatement("plugin", pluginEntry("a", "1.0.1", { tarballSha: "f".repeat(64) }), NOW);
  assert.deepEqual(findStatementRegressions([before], [newVersion]), []);
});

test("the head and index-v2.json must agree", () => {
  const index = { plugins: [pluginEntry("a", "1.0.0")], skills: [skillEntry("s", "2.0.0")] };
  const head = buildHead([render("plugin", index.plugins[0]), render("skill", index.skills[0])], { generatedAt: NOW });
  assert.deepEqual(compareHeadWithIndex(head, index), []);
  assert.match(compareHeadWithIndex(head, { ...index, plugins: [pluginEntry("a", "1.0.1")] })[0], /lists 1\.0\.1, the head's stable is 1\.0\.0/);
  assert.match(compareHeadWithIndex(head, { ...index, skills: [] })[0], /skill s: in the head, not in index-v2.json/);
  assert.match(compareHeadWithIndex(head, { ...index, plugins: [...index.plugins, pluginEntry("b", "1.0.0")] })[0], /plugin b: in index-v2.json/);
});

test("a plugin with only a pre-release is in the head's beta channel, not in index-v2.json", () => {
  const stable = pluginEntry("a", "1.0.0");
  const betaOnly = pluginEntry("b", "1.0.0-beta.1");
  const nextBeta = pluginEntry("a", "1.1.0-beta.1");
  const index = { plugins: [stable], skills: [] };
  const head = buildHead([render("plugin", stable), render("plugin", betaOnly), render("plugin", nextBeta)], { generatedAt: NOW });
  assert.match(compareHeadWithIndex(head, index).join("\n"), /plugin b: in the head, not in index-v2.json/);
  assert.deepEqual(compareHeadWithIndex(head, index, { prereleasePlugins: [betaOnly, nextBeta] }), []);
  assert.match(compareHeadWithIndex(head, index, { prereleasePlugins: [betaOnly, pluginEntry("a", "1.2.0-beta.1")] }).join("\n"), /the head's beta is 1\.1\.0-beta\.1/);
});

test("a signed document must match its trusted comment", () => {
  const rendered = render("plugin", pluginEntry("a", "1.0.0"));
  assert.equal(parseSignedDocument(rendered.bytes, rendered.trustedComment).name, "a");
  assert.throws(() => parseSignedDocument(rendered.bytes, statementTrustedComment("plugin", "b", "1.0.0", rendered.sha256)), /does not match/);
  const head = renderHead(buildHead([rendered], { generatedAt: NOW }));
  assert.equal(parseSignedDocument(head.bytes, headTrustedComment(1, head.sha256)).seq, 1);
  assert.throws(() => parseSignedDocument(head.bytes, headTrustedComment(2, head.sha256)), /does not match/);
  assert.throws(() => parseSignedDocument(Buffer.from('{"schema":2}'), "graphrt-plugins index-v2.json plugins=0 generated_at=x"), /does not match/);
});

/** A throwaway, unencrypted key pair (never the real catalog key). */
function createThrowawayKeyPair(directory) {
  const keyPath = join(directory, "throwaway.key");
  const publicKeyPath = join(directory, "throwaway.pub");
  const result = spawnSync("minisign", ["-G", "-W", "-p", publicKeyPath, "-s", keyPath], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(result.status, 0, result.stderr);
  return { keyPath, publicKeyPath };
}

function stageCatalog(catalogDirectory, entries) {
  for (const directoryName of ["icons", "details"]) mkdirSync(join(catalogDirectory, directoryName), { recursive: true });
  for (const entry of entries) {
    writeFileSync(join(catalogDirectory, "icons", `icon-${entry.name}-0123456789ab.svg`), "<svg/>");
    writeFileSync(join(catalogDirectory, "details", `plugin-${entry.name}-${entry.version}.json`), "{}\n");
  }
}

test("writeMarketplaceFiles writes signed statements, the head, the blobs and the upload plan", { skip: skipWithoutMinisign }, () => {
  withScratchDirectory((directory) => {
    const { keyPath, publicKeyPath } = createThrowawayKeyPair(directory);
    const indexV2 = { schema: 2, generated_at: "2026-12-02T05:00:00Z", plugins: [pluginEntry("a", "1.0.0"), pluginEntry("b", "0.2.0")], skills: [skillEntry("s", "1.0.0")] };
    const catalogDirectory = join(directory, "catalog");
    stageCatalog(catalogDirectory, indexV2.plugins);
    const outputDirectory = join(directory, "marketplace");
    const lines = [];
    const built = writeMarketplaceFiles(outputDirectory, { indexV2, catalogDirectory, generatedAt: NOW, baseUrl: BASE, keyPath, publicKeyPath, log: (line) => lines.push(line) });
    assert.equal(built.signed, true);
    assert.equal(built.statements.length, 3);
    assert.match(lines.join("\n"), /head seq 1, 2 plugins and 1 skills, 3 statements, 4 blobs; signed and verified/);
    for (const path of ["head.json", "head.json.minisig", "statements/plugin/a/1.0.0.json.minisig", "statements/skill/s/1.0.0.json", "blobs/icons/icon-a-0123456789ab.svg", "blobs/details/plugin-b-0.2.0.json"]) {
      assert.ok(existsSync(join(outputDirectory, path)), path);
    }
    const headBytes = readFileSync(join(outputDirectory, "head.json"));
    assert.match(readFileSync(join(outputDirectory, "head.json.minisig"), "utf8"), new RegExp(`trusted comment: graphrt head seq=1 sha256=${sha256(headBytes)}`));
    const verify = spawnSync("minisign", ["-V", "-q", "-p", publicKeyPath, "-m", join(outputDirectory, "statements/plugin/a/1.0.0.json")], { encoding: "utf8" });
    assert.equal(verify.status, 0, verify.stderr);
    const plan = JSON.parse(readFileSync(built.uploadPlanPath, "utf8"));
    assert.equal(plan.seq, 1);
    assert.equal(plan.head.sha256, sha256(headBytes));
    assert.equal(plan.blobs.length, 4);

    // The next run keeps published_at, so an unchanged version keeps its statement bytes.
    const previousStatements = built.statements.map(({ statement }) => statement);
    const later = new Date("2026-12-03T00:00:00Z");
    const next = writeMarketplaceFiles(join(directory, "next"), { indexV2, catalogDirectory, previousHead: built.head, previousStatements, generatedAt: later, baseUrl: BASE, keyPath, publicKeyPath, log: () => {} });
    assert.equal(next.head.seq, 2);
    assert.deepEqual(next.statements.map(({ sha256: digest }) => digest), built.statements.map(({ sha256: digest }) => digest));

    const tampered = { ...indexV2, plugins: [pluginEntry("a", "1.0.0", { tarballSha: "9".repeat(64) }), indexV2.plugins[1]] };
    assert.throws(() => writeMarketplaceFiles(join(directory, "bad"), { indexV2: tampered, catalogDirectory, previousHead: built.head, previousStatements, generatedAt: later, baseUrl: BASE, keyPath, publicKeyPath, log: () => {} }), /refusing to change published versions/);
  });
});

test("without a key a dry run writes unsigned files and a real publish refuses", () => {
  withScratchDirectory((directory) => {
    const indexV2 = { schema: 2, generated_at: "x", plugins: [pluginEntry("a", "1.0.0")], skills: [] };
    const catalogDirectory = join(directory, "catalog");
    stageCatalog(catalogDirectory, indexV2.plugins);
    const keyPath = join(directory, "missing.key");
    const lines = [];
    const built = writeMarketplaceFiles(join(directory, "out"), { indexV2, catalogDirectory, generatedAt: NOW, baseUrl: BASE, keyPath, dryRun: true, log: (line) => lines.push(line) });
    assert.equal(built.signed, false);
    assert.match(lines.join("\n"), /unsigned/);
    assert.throws(() => writeMarketplaceFiles(join(directory, "out"), { indexV2, catalogDirectory, generatedAt: NOW, baseUrl: BASE, keyPath, log: () => {} }), /refusing to publish unsigned marketplace files/);
  });
});

test("a blob the index links must be staged", () => {
  withScratchDirectory((directory) => {
    const indexV2 = { schema: 2, generated_at: "x", plugins: [pluginEntry("a", "1.0.0")], skills: [] };
    assert.throws(() => writeMarketplaceFiles(join(directory, "out"), { indexV2, catalogDirectory: join(directory, "empty"), generatedAt: NOW, baseUrl: BASE, keyPath: join(directory, "k"), dryRun: true, log: () => {} }), /is not staged/);
  });
});
