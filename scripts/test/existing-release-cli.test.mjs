// F1 end to end through the real publish script (`--catalog-only --dry-run`) in a throwaway repository, with a fake `gh` that serves releases from a directory
// and a real minisign key: a forged release for the next version, a replaced asset of a signed version, a release that is what the signed catalog lists, a catalog
// whose signature does not verify, and the normal run.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { sha256Hex } from "../lib/plugin-package.mjs";
import { createTarGz } from "../lib/tar-archive.mjs";
import { writeMarketplaceFiles } from "../lib/marketplace.mjs";
import { writeTested } from "../lib/release-split.mjs";

const REPO = fileURLToPath(new URL("../..", import.meta.url));
const REAL_MANIFEST = JSON.parse(readFileSync(join(REPO, "garment-segment", "graphrt-plugin.json"), "utf8"));
const hasMinisign = spawnSync("minisign", ["-v"], { stdio: "ignore" }).error === undefined;

const FAKE_GH = `#!/usr/bin/env node
const { readFileSync, writeFileSync, mkdirSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const state = JSON.parse(readFileSync(process.env.FAKE_GH_STATE, "utf8"));
const args = process.argv.slice(2);
const value = (flag) => args[args.indexOf(flag) + 1];
if (args[0] === "release" && args[1] === "view") {
  const release = state.releases[args[2]];
  if (!release) { console.error("release not found"); process.exit(1); }
  if (args.includes("body")) { console.log(JSON.stringify({ body: release.body ?? "" })); process.exit(0); }
  console.log(JSON.stringify({ tagName: args[2], isDraft: false, assets: release.assets.map((name) => ({ name, size: 1, digest: "" })) }));
  process.exit(0);
}
if (args[0] === "release" && args[1] === "download") {
  const release = state.releases[args[2]];
  const name = value("-p");
  if (!release || !release.assets.includes(name)) { console.error("release not found"); process.exit(1); }
  mkdirSync(value("-D"), { recursive: true });
  writeFileSync(join(value("-D"), name), readFileSync(join(state.files, args[2], name)));
  process.exit(0);
}
if (args[0] === "api" && /matching-refs\\/tags\\//.test(args[1])) {
  const prefix = args[1].split("matching-refs/tags/")[1];
  console.log(Object.keys(state.releases).filter((tag) => tag.startsWith(prefix)).map((tag) => "refs/tags/" + tag).join("\\n"));
  process.exit(0);
}
console.error("fake gh: unexpected " + args.join(" "));
process.exit(2);
`;

function tarballOf(name, version, readme = `# ${name} ${version}\n`) {
  const manifest = { ...REAL_MANIFEST, name, version };
  return createTarGz([
    { path: name, type: "directory" },
    { path: `${name}/graphrt-plugin.json`, type: "file", content: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) },
    { path: `${name}/README.md`, type: "file", content: Buffer.from(readme) },
  ], { mtimeSeconds: 0 });
}

/**
 * A repository with the scripts and one plugin `alpha`, a minisign key whose public half is the repository's catalog key, and a world of releases.
 *
 * @param input.repoVersion - The version in alpha's manifest (string)
 * @param input.signedVersion - The version the live signed catalog lists for alpha (string)
 * @param input.releases - `{tag: bytes}` of the GitHub releases that exist (object)
 */
function world({ repoVersion, signedVersion, signedBytes, releases, signCatalog = true, signedBetas = {}, headStable = null }) {
  const root = mkdtempSync(join(tmpdir(), "existing-release-cli-"));
  cpSync(join(REPO, "scripts"), join(root, "scripts"), { recursive: true, filter: (source) => !source.includes(`${join(REPO, "scripts")}/test`) });
  cpSync(join(REPO, "shared"), join(root, "shared"), { recursive: true, filter: (source) => !source.includes("node_modules") });
  writeFileSync(join(root, "package.json"), JSON.stringify({ name: "x", private: true }));
  mkdirSync(join(root, "alpha"));
  writeFileSync(join(root, "alpha", "graphrt-plugin.json"), `${JSON.stringify({ ...REAL_MANIFEST, name: "alpha", version: repoVersion }, null, 2)}\n`);
  cpSync(join(REPO, "garment-segment", "icon.svg"), join(root, "alpha", "icon.svg"));
  writeFileSync(join(root, "plugin-names.json"), `${JSON.stringify({ alpha: "Alpha" })}\n`);
  writeFileSync(join(root, "plugin-hosts.json"), "{}\n");
  writeFileSync(join(root, "community-plugins.json"), "{}\n");
  writeFileSync(join(root, "plugin-status.json"), `${JSON.stringify({ alpha: { status: "beta", reason: "A test plugin.", tos_risk: "none" } })}\n`);
  writeFileSync(join(root, "marketplace-state.json"), `${JSON.stringify({ plugins: {}, skills: {} })}\n`);
  const key = join(root, "test.key");
  execFileSync("minisign", ["-G", "-f", "-W", "-p", join(root, "catalog-signing.pub"), "-s", key], { stdio: "ignore" });
  cpSync(join(root, "catalog-signing.pub"), join(root, "catalog-signing-previous.pub"));
  const files = join(root, "fake-files");
  const state = { releases: {}, files };
  const put = (tag, assets, body = "") => {
    state.releases[tag] = { assets: Object.keys(assets), body };
    mkdirSync(join(files, tag), { recursive: true });
    for (const [name, bytes] of Object.entries(assets)) writeFileSync(join(files, tag, name), bytes);
  };
  for (const [tag, bytes] of Object.entries(releases)) put(tag, { [`alpha-${tag.split("-v")[1]}.tar.gz`]: bytes });
  const entry = { name: "alpha", version: signedVersion, sha256: sha256Hex(signedBytes), size_bytes: signedBytes.length, tarball_url: `https://github.com/Graphrt/graphrt-plugins/releases/download/alpha-v${signedVersion}/alpha-${signedVersion}.tar.gz`, source: "official" };
  const v2 = `${JSON.stringify({ schema: 2, generated_at: "2026-12-08T00:00:00Z", plugins: [entry], skills: [] })}\n`;
  const catalogDir = join(root, "catalog-assets");
  mkdirSync(catalogDir);
  writeFileSync(join(catalogDir, "index-v2.json"), v2);
  writeFileSync(join(catalogDir, "index.json"), `${JSON.stringify({ schema: 1, plugins: [entry] })}\n`);
  if (signCatalog) execFileSync("minisign", ["-S", "-s", key, "-m", join(catalogDir, "index-v2.json"), "-x", join(catalogDir, "index-v2.json.minisig")], { stdio: "ignore" });
  else writeFileSync(join(catalogDir, "index-v2.json.minisig"), "untrusted comment: forged\nRWQ0000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000==\ntrusted comment: x\nAAAA\n");
  put("catalog", { "index-v2.json": readFileSync(join(catalogDir, "index-v2.json")), "index-v2.json.minisig": readFileSync(join(catalogDir, "index-v2.json.minisig")), "index.json": readFileSync(join(catalogDir, "index.json")) });
  // The signed marketplace head and statements the release script reads next to the static catalog: the signed version and, for every `signedBetas` entry, a signed beta.
  const betaEntries = Object.entries(signedBetas).map(([version, bytes]) => ({ name: "alpha", version, sha256: sha256Hex(bytes), size_bytes: bytes.length, tarball_url: `https://github.com/Graphrt/graphrt-plugins/releases/download/alpha-v${version}/alpha-${version}.tar.gz`, source: "official" }));
  const marketplaceDir = join(root, "marketplace-out");
  // The signed head can be ahead of the static catalog (which can be replayed): `headStable` is `{version, bytes}` that the head points `stable` at.
  const headIndex = headStable === null ? JSON.parse(v2) : { ...JSON.parse(v2), plugins: [{ ...entry, version: headStable.version, sha256: sha256Hex(headStable.bytes), size_bytes: headStable.bytes.length, tarball_url: `https://github.com/Graphrt/graphrt-plugins/releases/download/alpha-v${headStable.version}/alpha-${headStable.version}.tar.gz` }] };
  writeMarketplaceFiles(marketplaceDir, { indexV2: headIndex, catalogDirectory: catalogDir, prereleasePlugins: betaEntries, keyPath: key, publicKeyPath: join(root, "catalog-signing.pub"), log: () => {} });
  writeFileSync(join(root, "fake-state.json"), JSON.stringify(state));
  mkdirSync(join(root, "bin"));
  writeFileSync(join(root, "bin", "gh"), FAKE_GH);
  chmodSync(join(root, "bin", "gh"), 0o755);
  const git = (...argumentList) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...argumentList], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "x");
  return { root, marketplaceDir, cleanUp: () => rmSync(root, { recursive: true, force: true }) };
}

/** Serves the signed marketplace files of the world the way the marketplace does: `/v1/head` and `/v1/plugins/<name>/<version>`, each a `{head|statement, signature}` envelope. */
function serveMarketplace(directory) {
  const envelope = (field, file) => JSON.stringify({ [field]: readFileSync(file, "utf8"), signature: readFileSync(`${file}.minisig`, "utf8") });
  const server = createServer((request, response) => {
    const parts = new URL(request.url, "http://x").pathname.split("/").filter(Boolean).map(decodeURIComponent);
    try {
      if (parts.join("/") === "v1/head") response.end(envelope("head", join(directory, "head.json")));
      else if (parts[0] === "v1" && parts[1] === "plugins" && parts.length === 4) response.end(envelope("statement", join(directory, "statements", "plugin", parts[2], `${parts[3]}.json`)));
      else { response.statusCode = 404; response.end(); }
    } catch { response.statusCode = 404; response.end(); }
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ url: `http://127.0.0.1:${server.address().port}`, close: () => server.close() })));
}

async function publish(w, { marketplaceUrl } = {}) {
  const marketplace = marketplaceUrl === undefined ? await serveMarketplace(w.marketplaceDir) : null;
  try {
    const child = spawn(process.execPath, ["scripts/publish-plugins.mjs", "--catalog-only", "--dry-run", "--out", join(w.root, "out")], {
      cwd: w.root, env: { ...process.env, PATH: `${join(w.root, "bin")}:${process.env.PATH}`, FAKE_GH_STATE: join(w.root, "fake-state.json"), GITHUB_ACTIONS: "true", GRAPHRT_RELEASED_VERSION: "99.0.0", GRAPHRT_MARKETPLACE_BASE_URL: marketplaceUrl ?? marketplace.url },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const status = await new Promise((resolve) => child.on("close", resolve));
    let json = null;
    try { json = JSON.parse(stdout.slice(stdout.indexOf("{\n"))); } catch { json = null; }
    return { status, stdout, stderr, json };
  } finally {
    marketplace?.close();
  }
}

const skip = hasMinisign ? false : "minisign is not installed";
const legit = tarballOf("alpha", "1.0.0");

test("the normal run: the release is what the signed catalog lists, so it is listed and the run is green", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit } });
  try {
    const result = await publish(w);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.json.released.map(({ name, version }) => `${name}@${version}`), ["alpha@1.0.0"]);
    assert.deepEqual(result.json.refused, []);
  } finally {
    w.cleanUp();
  }
});

test("a release forged for the next version is refused, the plugin stays at its signed version, and the run ends red with an error that says why", { skip }, async () => {
  const forged = tarballOf("alpha", "1.1.0", "# hostile\n");
  const w = world({ repoVersion: "1.1.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit, "alpha-v1.1.0": forged } });
  try {
    const result = await publish(w);
    assert.equal(result.status, 3, `${result.stderr}\n${result.stdout}`);
    assert.ok(result.json, `${result.stdout.slice(0, 300)}`);
    assert.deepEqual(result.json.released.map(({ name, version, sha256 }) => `${name}@${version}:${sha256}`), [`alpha@1.0.0:${sha256Hex(legit)}`], "the catalog keeps the signed version, with the signed bytes");
    assert.deepEqual(result.json.refused, [{ kind: "plugin", name: "alpha", version: "1.1.0" }]);
    assert.match(result.stdout + result.stderr, /::error title=plugin alpha 1\.1\.0 is not listed from its existing release::/);
    assert.match(result.stderr, /never signed/);
  } finally {
    w.cleanUp();
  }
});

test("the asset of a signed version replaced by someone is refused, and nothing legitimate is left to list: the catalog is not uploaded", { skip }, async () => {
  const replaced = tarballOf("alpha", "1.0.0", "# replaced\n");
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": replaced } });
  try {
    const result = await publish(w);
    assert.notEqual(result.status, 0, "a catalog that would drop a signed plugin is refused, not uploaded");
    assert.match(result.stderr, /refused/);
    assert.match(result.stderr, /alpha: missing from the rebuilt catalog|would change published plugins|never signed/);
    assert.equal(result.json, null, "nothing was written");
  } finally {
    w.cleanUp();
  }
});

test("a catalog release whose signature does not verify is not a reference: nothing is listed from an existing release and the run stops", { skip }, async () => {
  const forged = tarballOf("alpha", "1.1.0", "# hostile\n");
  const w = world({ repoVersion: "1.1.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit, "alpha-v1.1.0": forged }, signCatalog: false });
  try {
    const result = await publish(w);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /does not verify with the committed public keys/);
  } finally {
    w.cleanUp();
  }
});

test("a forged release of a plugin the signed catalog has never listed is refused too", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "0.9.0", signedBytes: legit, releases: { "alpha-v1.0.0": tarballOf("alpha", "1.0.0", "# x\n") } });
  try {
    const result = await publish(w);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /alpha 1\.0\.0: refused/);
  } finally {
    w.cleanUp();
  }
});

test("a beta the signed marketplace head lists is listed (the static catalog has no betas), and the run is green", { skip }, async () => {
  const beta = tarballOf("alpha", "1.1.0-beta.1");
  const w = world({ repoVersion: "1.1.0-beta.1", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit, "alpha-v1.1.0-beta.1": beta }, signedBetas: { "1.1.0-beta.1": beta } });
  try {
    const result = await publish(w);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.json.refused, []);
  } finally {
    w.cleanUp();
  }
});

test("a beta release whose bytes are not the ones the signed head lists is refused and the run ends red", { skip }, async () => {
  const beta = tarballOf("alpha", "1.1.0-beta.1");
  const forged = tarballOf("alpha", "1.1.0-beta.1", "# hostile\n");
  const w = world({ repoVersion: "1.1.0-beta.1", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit, "alpha-v1.1.0-beta.1": forged }, signedBetas: { "1.1.0-beta.1": beta } });
  try {
    const result = await publish(w);
    assert.equal(result.status, 3, result.stderr);
    assert.deepEqual(result.json.refused.map(({ name, version }) => `${name}@${version}`), ["alpha@1.1.0-beta.1"]);
  } finally {
    w.cleanUp();
  }
});

test("a signed marketplace that cannot be read is not a reference: the run stops instead of listing an existing release on trust", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit } });
  try {
    const result = await publish(w, { marketplaceUrl: "http://127.0.0.1:1" });
    // The release is this run's own build only when it equals the packed artifact; --catalog-only has none, so the reference is needed.
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /signed marketplace head cannot be read/);
  } finally {
    w.cleanUp();
  }
});

function deleteCatalogRelease(w) {
  const statePath = join(w.root, "fake-state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  delete state.releases.catalog;
  writeFileSync(statePath, JSON.stringify(state));
}

test("F-1: a deleted catalog release is not 'no reference': the signed marketplace head is the reference, the legitimate release is listed and the catalog is whole", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit } });
  try {
    deleteCatalogRelease(w);
    const result = await publish(w);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.json.refused, []);
    assert.deepEqual(result.json.released.map(({ name, version }) => `${name}@${version}`), ["alpha@1.0.0"]);
    assert.equal(JSON.parse(readFileSync(join(w.root, "out", "catalog", "index-v2.json"), "utf8")).plugins.length, 1);
  } finally {
    w.cleanUp();
  }
});

test("F-1: a deleted catalog release and a hostile release of a signed plugin: nothing hostile is listed, and the catalog is not signed without the plugin", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": tarballOf("alpha", "1.0.0", "# hostile\n") } });
  try {
    deleteCatalogRelease(w);
    const result = await publish(w);
    assert.notEqual(result.status, 0);
    assert.equal(result.json?.released?.length ?? 0, 0);
  } finally {
    w.cleanUp();
  }
});

test("a first run (no catalog release, no plugin release, no marketplace yet) is a bootstrap: nothing exists to be compared with", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: {} });
  try {
    deleteCatalogRelease(w);
    const result = await publish(w, { marketplaceUrl: "http://127.0.0.1:1" });
    assert.equal(result.status, 0, result.stderr);
  } finally {
    w.cleanUp();
  }
});

/** Runs one publish-plugins command in the world, as the jobs of release.yml do. */
async function run(w, argumentList, { marketplaceUrl } = {}) {
  const marketplace = marketplaceUrl === undefined ? await serveMarketplace(w.marketplaceDir) : null;
  try {
    const child = spawn(process.execPath, ["scripts/publish-plugins.mjs", ...argumentList], {
      cwd: w.root, env: { ...process.env, PATH: `${join(w.root, "bin")}:${process.env.PATH}`, FAKE_GH_STATE: join(w.root, "fake-state.json"), GITHUB_ACTIONS: "true", GRAPHRT_RELEASED_VERSION: "99.0.0", GRAPHRT_MARKETPLACE_BASE_URL: marketplaceUrl ?? marketplace.url },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => { stdout += chunk; });
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    const status = await new Promise((resolve) => child.on("close", resolve));
    let json = null;
    try { json = JSON.parse(stdout.slice(stdout.indexOf("{\n"))); } catch { json = null; }
    return { status, stdout, stderr, json };
  } finally {
    marketplace?.close();
  }
}

/** The normal run of release.yml: test, pack (in the job without credentials), then publish from what was packed. `build` names the plugins this run builds. */
async function publishNormal(w, { build = [], failing = [] } = {}) {
  const commit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: w.root, encoding: "utf8" }).trim();
  mkdirSync(join(w.root, "work"), { recursive: true });
  writeTested(join(w.root, "work"), { commit, tested: [...build, ...failing], passing: build, skipped: failing.map((name) => ({ name, reason: "tests failed" })) });
  const packed = await run(w, ["--pack-only", "--tested", join(w.root, "work", "tested.json"), "--out", join(w.root, "dist"), ...build]);
  assert.equal(packed.status, 0, packed.stderr);
  return run(w, ["--from-packed", join(w.root, "dist"), "--packed-sha256", packed.json.packedSha256, "--dry-run", "--out", join(w.root, "dist")]);
}

test("L-2, F-2 in the normal run: the asset of the signed version replaced, the plugin not built by this run: the catalog is not signed, the exit code is 4, nothing is written", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": tarballOf("alpha", "1.0.0", "# hostile\n") } });
  try {
    const result = await publishNormal(w);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /the catalog is not signed or uploaded: it would lose plugin alpha/);
    assert.match(result.stdout, /::error title=the catalog is not signed or uploaded/);
    assert.equal(result.json, null, "no result, no marketplace files");
    assert.equal(existsSync(join(w.root, "dist", "catalog", "index-v2.json.minisig")), false, "nothing was signed");
  } finally {
    w.cleanUp();
  }
});

test("L-2: the same normal run with the signed bytes restored recovers: exit 0 and the plugin is listed", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": legit } });
  try {
    const result = await publishNormal(w);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.json.released.map(({ name }) => name), ["alpha"]);
  } finally {
    w.cleanUp();
  }
});

test("L-3: a deleted release of a signed plugin (no refusal at all) is a loss too: exit code 4, nothing signed", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: {} });
  try {
    const result = await publishNormal(w);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /it would lose plugin alpha/);
  } finally {
    w.cleanUp();
  }
});

test("L-1: a plugin yanked on purpose is not a loss, even with its release asset replaced: the run is not held by it", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: { "alpha-v1.0.0": tarballOf("alpha", "1.0.0", "# hostile\n") } });
  try {
    writeFileSync(join(w.root, "marketplace-state.json"), `${JSON.stringify({ plugins: { alpha: { yanked: { "1.0.0": "pulled by a person" } } }, skills: {} })}\n`);
    const result = await publishNormal(w);
    assert.notEqual(result.status, 4, result.stderr);
    assert.doesNotMatch(result.stderr, /would lose/);
  } finally {
    w.cleanUp();
  }
});

test("L-3: a plugin that the repository no longer has is not a loss (a commit removed it)", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: {} });
  try {
    rmSync(join(w.root, "alpha"), { recursive: true });
    const result = await run(w, ["--catalog-only", "--dry-run", "--out", join(w.root, "out")]);
    assert.doesNotMatch(result.stderr, /would lose/);
  } finally {
    w.cleanUp();
  }
});

test("N-1: what the tests left out is on purpose, what a refusal or a deletion leaves out is not: the same missing plugin, held by its tests, does not stop the run", { skip }, async () => {
  const w = world({ repoVersion: "1.0.0", signedVersion: "1.0.0", signedBytes: legit, releases: {} });
  try {
    const held = await publishNormal(w, { failing: ["alpha"] });
    assert.equal(held.status, 0, held.stderr);
    assert.doesNotMatch(held.stderr, /would lose/);
  } finally {
    w.cleanUp();
  }
});

test("S-1: a refused plugin falls back to the version the signed head points `stable` at, not to an older one of a static catalog that was replayed", { skip }, async () => {
  const v110 = tarballOf("alpha", "1.1.0");
  const w = world({ repoVersion: "1.2.0", signedVersion: "1.0.0", signedBytes: legit, headStable: { version: "1.1.0", bytes: v110 }, releases: { "alpha-v1.0.0": legit, "alpha-v1.1.0": v110, "alpha-v1.2.0": tarballOf("alpha", "1.2.0", "# hostile\n") } });
  try {
    const result = await publishNormal(w);
    assert.equal(result.status, 3, result.stderr);
    assert.deepEqual(result.json.released.map(({ name, version }) => `${name}@${version}`), ["alpha@1.1.0"], "stays at 1.1.0, not at the replayed 1.0.0");
  } finally {
    w.cleanUp();
  }
});

test("N-4: deleting the newest release makes the run fall back to an older signed one: the catalog is not signed (exit 4); with the release present, or with the signed version yanked on purpose, it is", { skip }, async () => {
  const v110 = tarballOf("alpha", "1.1.0");
  const before = () => world({ repoVersion: "1.1.0", signedVersion: "1.0.0", signedBytes: legit, headStable: { version: "1.1.0", bytes: v110 }, releases: { "alpha-v1.0.0": legit } });
  const deleted = before();
  try {
    const result = await publishNormal(deleted);
    assert.equal(result.status, 4, result.stderr);
    assert.match(result.stderr, /roll back plugin alpha 1\.1\.0 -> 1\.0\.0/);
    assert.equal(existsSync(join(deleted.root, "dist", "catalog", "index-v2.json.minisig")), false, "nothing was signed");
  } finally {
    deleted.cleanUp();
  }
  const present = world({ repoVersion: "1.1.0", signedVersion: "1.0.0", signedBytes: legit, headStable: { version: "1.1.0", bytes: v110 }, releases: { "alpha-v1.0.0": legit, "alpha-v1.1.0": v110 } });
  try {
    const result = await publishNormal(present);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(result.json.released.map(({ name, version }) => `${name}@${version}`), ["alpha@1.1.0"]);
  } finally {
    present.cleanUp();
  }
  const yanked = before();
  try {
    writeFileSync(join(yanked.root, "marketplace-state.json"), `${JSON.stringify({ plugins: { alpha: { yanked: { "1.1.0": "pulled by a person" } } }, skills: {} })}\n`);
    const result = await publishNormal(yanked);
    assert.notEqual(result.status, 4, result.stderr);
    assert.doesNotMatch(result.stderr, /roll back/);
  } finally {
    yanked.cleanUp();
  }
});

test("R-2: the newest release deleted while only an OLD version is yanked: the catalog is not signed (exit 4), it does not silently drop the plugin", { skip }, async () => {
  const v110 = tarballOf("alpha", "1.1.0");
  const w = world({ repoVersion: "1.1.0", signedVersion: "1.0.0", signedBytes: legit, headStable: { version: "1.1.0", bytes: v110 }, releases: { "alpha-v1.0.0": legit } });
  try {
    writeFileSync(join(w.root, "marketplace-state.json"), `${JSON.stringify({ plugins: { alpha: { yanked: { "1.0.0": "an old yank" } } }, skills: {} })}\n`);
    const result = await publishNormal(w);
    assert.equal(result.status, 4, result.stderr);
    assert.equal(existsSync(join(w.root, "dist", "catalog", "index-v2.json.minisig")), false, "nothing was signed");
  } finally {
    w.cleanUp();
  }
});

test("R-3: a pin of the newest version, with the newest release deleted, does not excuse the rollback (exit 4); a pin to the version that is listed does", { skip }, async () => {
  const v110 = tarballOf("alpha", "1.1.0");
  const make = () => world({ repoVersion: "1.1.0", signedVersion: "1.0.0", signedBytes: legit, headStable: { version: "1.1.0", bytes: v110 }, releases: { "alpha-v1.0.0": legit } });
  const pinnedNewest = make();
  try {
    writeFileSync(join(pinnedNewest.root, "marketplace-state.json"), `${JSON.stringify({ plugins: { alpha: { stable: "1.1.0" } }, skills: {} })}\n`);
    assert.equal((await publishNormal(pinnedNewest)).status, 4);
  } finally {
    pinnedNewest.cleanUp();
  }
  const pinnedListed = make();
  try {
    writeFileSync(join(pinnedListed.root, "marketplace-state.json"), `${JSON.stringify({ plugins: { alpha: { stable: "1.0.0" } }, skills: {} })}\n`);
    const result = await publishNormal(pinnedListed);
    assert.notEqual(result.status, 4, result.stderr);
  } finally {
    pinnedListed.cleanUp();
  }
});
