import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NATIVE_PLATFORMS, PRIMARY_NATIVE_PLATFORM, assertPlatformTree, findNativeDependencies, matchesPlatform, planNativePlatforms,
  pruneOrphanedOptionalPackages, pruneOtherLibcPackages, readProductionLockfile,
} from "../lib/native-platforms.mjs";
import {
  buildCatalogEntry, describeCatalogArtifacts, findCatalogRegressions, listPluginNames, npmInstallArguments, parseTarballName, sha256Hex,
  tarballNameFor,
} from "../lib/plugin-package.mjs";
import { createTarGz } from "../lib/tar-archive.mjs";
import { verifyTarball } from "../lib/tarball-verification.mjs";
import { renderReleaseNotes } from "../lib/release-notes.mjs";
import { findPublishedTarballs, planReleaseAssets } from "../lib/release-plan.mjs";
import { REPO_ROOT } from "../plugins.mjs";

const BINDINGS = {
  "linux-x64": { os: ["linux"], cpu: ["x64"] },
  "linux-x64-musl": { os: ["linux"], cpu: ["x64"] },
  "linux-arm64": { os: ["linux"], cpu: ["arm64"] },
  "darwin-arm64": { os: ["darwin"], cpu: ["arm64"] },
  "darwin-x64": { os: ["darwin"], cpu: ["x64"] },
  "win32-x64": { os: ["win32"], cpu: ["x64"] },
};

/** A lockfile shaped like duckdb's: the plugin needs `engine`, which loads one of the optional `engine-<platform>` bindings. */
function nativeLockfile(bindingNames = Object.keys(BINDINGS)) {
  const packages = {
    "": { name: "demo", dependencies: { engine: "1.0.0" } },
    "node_modules/engine": { version: "1.0.0", optionalDependencies: Object.fromEntries(bindingNames.map((name) => [`engine-${name}`, "1.0.0"])) },
  };
  for (const name of bindingNames) packages[`node_modules/engine-${name}`] = { version: "1.0.0", optional: true, ...BINDINGS[name] };
  return { lockfileVersion: 3, packages };
}

function withScratchDirectory(action) {
  const scratchDirectory = mkdtempSync(join(tmpdir(), "native-platforms-test-"));
  try {
    return action(scratchDirectory);
  } finally {
    rmSync(scratchDirectory, { recursive: true, force: true });
  }
}

/** Writes a plugin directory with the lockfile and the given installed packages (`{name: package.json fields}`). */
function writePluginTree(pluginDirectory, lockfile, installed) {
  mkdirSync(pluginDirectory, { recursive: true });
  writeFileSync(join(pluginDirectory, "package.json"), JSON.stringify({ name: "demo", dependencies: { engine: "1.0.0" } }));
  writeFileSync(join(pluginDirectory, "package-lock.json"), JSON.stringify(lockfile));
  for (const [name, fields] of Object.entries(installed)) {
    mkdirSync(join(pluginDirectory, "node_modules", name), { recursive: true });
    writeFileSync(join(pluginDirectory, "node_modules", name, "package.json"), JSON.stringify({ name, version: "1.0.0", ...fields }));
  }
}

test("a plugin is native when a package it always installs depends on platform-specific packages", () => {
  const plan = planNativePlatforms(nativeLockfile());
  assert.deepEqual(plan.platforms, NATIVE_PLATFORMS);
  assert.deepEqual(plan.skipped, []);
  assert.deepEqual(plan.dependencies.map(({ name, bindings }) => [name, bindings.length]), [["engine", 6]]);
  assert.equal(planNativePlatforms({ packages: { "": { dependencies: { left: "1" } }, "node_modules/left": { version: "1" } } }), null);
  assert.equal(planNativePlatforms(null), null);
});

test("bindings reached only through an optional or dev package do not make a plugin native", () => {
  const optionalOnly = nativeLockfile();
  optionalOnly.packages["node_modules/engine"].optional = true;
  assert.equal(planNativePlatforms(optionalOnly), null, "like pdf-tools: @napi-rs/canvas is an optional dependency of pdfjs-dist");
  const devOnly = nativeLockfile();
  for (const entry of Object.values(devOnly.packages).slice(1)) entry.dev = true;
  assert.equal(planNativePlatforms(devOnly), null, "like document-templates: the canvas bindings are dev dependencies");
});

test("a platform without a binding in the lockfile is skipped with the reason", () => {
  const plan = planNativePlatforms(nativeLockfile(["linux-x64", "darwin-arm64"]));
  assert.deepEqual(plan.platforms, ["linux-x64", "darwin-arm64"]);
  assert.deepEqual(plan.skipped.map(({ platform }) => platform), ["linux-arm64", "darwin-x64", "win32-x64"]);
  assert.match(plan.skipped[0].reason, /no binding of `engine` for it/);
});

test("platform matching follows npm: os, cpu, exclusions and libc on Linux only", () => {
  assert.ok(matchesPlatform({ os: ["linux"], cpu: ["x64"] }, "linux-x64"));
  assert.ok(!matchesPlatform({ os: ["linux"], cpu: ["x64"], libc: ["musl"] }, "linux-x64"));
  assert.ok(matchesPlatform({ os: ["linux"], cpu: ["x64"], libc: ["glibc"] }, "linux-x64"));
  assert.ok(matchesPlatform({ os: ["darwin"], libc: ["glibc"] }, "darwin-arm64"), "libc restricts Linux only");
  assert.ok(!matchesPlatform({ os: ["!win32"] }, "win32-x64"));
  assert.ok(matchesPlatform({ os: ["!win32"] }, "darwin-x64"));
  assert.ok(!matchesPlatform({ cpu: ["wasm32"] }, "linux-x64"));
});

test("npm keeps optional dependencies only for a platform tarball, and selects that platform", () => {
  assert.deepEqual(npmInstallArguments(null), ["ci", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"]);
  const linuxArguments = npmInstallArguments("linux-arm64");
  assert.ok(!linuxArguments.includes("--omit=optional"), "the binding is an optional dependency");
  assert.ok(linuxArguments.includes("--ignore-scripts"));
  assert.deepEqual(linuxArguments.filter((argument) => /^--(os|cpu|libc)=/.test(argument)), ["--os=linux", "--cpu=arm64", "--libc=glibc"]);
  assert.deepEqual(npmInstallArguments("win32-x64").filter((argument) => /^--(os|cpu|libc)=/.test(argument)), ["--os=win32", "--cpu=x64"]);
});

test("a platform tree needs its binding and nothing built for another platform", () => {
  withScratchDirectory((scratchDirectory) => {
    const pluginDirectory = join(scratchDirectory, "demo");
    writePluginTree(pluginDirectory, nativeLockfile(), { engine: {}, "engine-linux-x64": { ...BINDINGS["linux-x64"], libc: ["glibc"] } });
    assert.doesNotThrow(() => assertPlatformTree(pluginDirectory, "linux-x64"));
    assert.throws(() => assertPlatformTree(pluginDirectory, "darwin-arm64"), /`engine-linux-x64` in node_modules is built for os linux, cpu x64, libc glibc, not darwin-arm64/);
    assert.throws(() => assertPlatformTree(pluginDirectory, null), /`engine` need platform-specific packages, so the plugin needs one tarball per platform/);
  });
});

test("the old packing (optional dependencies omitted) fails the check: the binding is missing", () => {
  withScratchDirectory((scratchDirectory) => {
    const pluginDirectory = join(scratchDirectory, "demo");
    writePluginTree(pluginDirectory, nativeLockfile(), { engine: {} });
    assert.throws(() => assertPlatformTree(pluginDirectory, "linux-x64"), /`engine` has no linux-x64 binding in node_modules \(expected `engine-linux-x64` or `engine-linux-x64-musl`\)/);
  });
});

test("the musl variants npm installs next to the glibc ones are removed (lockfiles do not record libc)", () => {
  withScratchDirectory((scratchDirectory) => {
    const pluginDirectory = join(scratchDirectory, "demo");
    writePluginTree(pluginDirectory, nativeLockfile(), {
      engine: {},
      "engine-linux-x64": { ...BINDINGS["linux-x64"], libc: ["glibc"] },
      "engine-linux-x64-musl": { ...BINDINGS["linux-x64-musl"], libc: ["musl"] },
    });
    assert.throws(() => assertPlatformTree(pluginDirectory, "linux-x64"), /`engine-linux-x64-musl` in node_modules is built for .*libc musl/);
    assert.deepEqual(pruneOtherLibcPackages(join(pluginDirectory, "node_modules"), "linux-x64"), ["engine-linux-x64-musl"]);
    assert.deepEqual(readdirSync(join(pluginDirectory, "node_modules")).sort(), ["engine", "engine-linux-x64"]);
    assert.doesNotThrow(() => assertPlatformTree(pluginDirectory, "linux-x64"));
  });
});

test("optional packages only a skipped binding needed are removed, chains included", () => {
  withScratchDirectory((scratchDirectory) => {
    const pluginDirectory = join(scratchDirectory, "demo");
    const lockfile = nativeLockfile(["linux-x64"]);
    // Like sharp: `engine-wasm` (no os or cpu) is needed only by the skipped `engine-freebsd`, and needs `wasm-runtime`.
    lockfile.packages["node_modules/engine"].optionalDependencies["engine-freebsd"] = "1.0.0";
    lockfile.packages["node_modules/engine-freebsd"] = { version: "1.0.0", optional: true, os: ["freebsd"], dependencies: { "engine-wasm": "1.0.0" } };
    lockfile.packages["node_modules/engine-wasm"] = { version: "1.0.0", optional: true, dependencies: { "wasm-runtime": "1.0.0" } };
    lockfile.packages["node_modules/wasm-runtime"] = { version: "1.0.0", optional: true };
    writePluginTree(pluginDirectory, lockfile, {
      engine: { optionalDependencies: { "engine-linux-x64": "1.0.0", "engine-freebsd": "1.0.0" } },
      "engine-linux-x64": BINDINGS["linux-x64"],
      "engine-wasm": { dependencies: { "wasm-runtime": "1.0.0" } },
      "wasm-runtime": {},
    });
    assert.deepEqual(pruneOrphanedOptionalPackages(pluginDirectory), ["engine-wasm", "wasm-runtime"]);
    assert.deepEqual(readdirSync(join(pluginDirectory, "node_modules")).sort(), ["engine", "engine-linux-x64"]);
  });
});

test("every plugin whose production dependencies need bindings is packed per platform, with a linux-x64 tarball", () => {
  const nativePlugins = listPluginNames().filter((pluginName) => planNativePlatforms(readProductionLockfile(join(REPO_ROOT, pluginName))));
  assert.ok(nativePlugins.includes("duckdb") && nativePlugins.includes("image-tools"), `native plugins: ${nativePlugins.join(", ")}`);
  for (const pluginName of nativePlugins) {
    const plan = planNativePlatforms(readProductionLockfile(join(REPO_ROOT, pluginName)));
    assert.ok(plan.platforms.includes(PRIMARY_NATIVE_PLATFORM), `${pluginName} needs a ${PRIMARY_NATIVE_PLATFORM} binding`);
    for (const platform of plan.platforms) assert.ok(!npmInstallArguments(platform).includes("--omit=optional"), `${pluginName} ${platform} keeps its binding`);
  }
  const lockfile = readProductionLockfile(join(REPO_ROOT, "duckdb"));
  assert.deepEqual(findNativeDependencies(lockfile).map(({ name }) => name), ["@duckdb/node-bindings"]);
});

test("tarball names carry the platform of a native plugin", () => {
  assert.equal(tarballNameFor("duckdb", "0.1.1", "linux-x64"), "duckdb-0.1.1-linux-x64.tar.gz");
  assert.deepEqual(parseTarballName("duckdb-0.1.1-darwin-arm64.tar.gz", "duckdb", "0.1.1"), { platform: "darwin-arm64" });
  assert.deepEqual(parseTarballName("duckdb-0.1.1.tar.gz", "duckdb", "0.1.1"), { platform: null });
  assert.equal(parseTarballName("duckdb-0.1.1-freebsd-x64.tar.gz", "duckdb", "0.1.1"), null);
  assert.equal(parseTarballName("duckdb-0.1.0-linux-x64.tar.gz", "duckdb", "0.1.1"), null);
});

function nativeArtifacts(pluginName, version, platforms = NATIVE_PLATFORMS) {
  return platforms.map((platform, index) => ({ platform, tarballName: tarballNameFor(pluginName, version, platform), sha256: String(index).repeat(64), sizeBytes: 1000 + index }));
}

test("a native catalog entry lists every platform tarball and points its top level at linux-x64", () => {
  const manifest = { name: "duckdb", version: "0.1.1", nodes: [], permissions: {} };
  const artifacts = nativeArtifacts("duckdb", "0.1.1");
  const entry = buildCatalogEntry(manifest, { sha256: artifacts[0].sha256, sizeBytes: artifacts[0].sizeBytes, artifacts });
  const releaseBase = "https://github.com/Graphrt/graphrt-plugins/releases/download/duckdb-v0.1.1";
  assert.equal(entry.tarball_url, `${releaseBase}/duckdb-0.1.1-linux-x64.tar.gz`);
  assert.equal(entry.sha256, artifacts[0].sha256);
  assert.deepEqual(Object.keys(entry.platforms), NATIVE_PLATFORMS);
  assert.deepEqual(entry.platforms["darwin-arm64"], { tarball_url: `${releaseBase}/duckdb-0.1.1-darwin-arm64.tar.gz`, sha256: "2".repeat(64), size_bytes: 1002 });
  assert.deepEqual(Object.keys(entry).slice(Object.keys(entry).indexOf("size_bytes"), Object.keys(entry).indexOf("size_bytes") + 2), ["size_bytes", "platforms"]);
  const plainEntry = buildCatalogEntry({ ...manifest, name: "open-meteo" }, { sha256: "a".repeat(64), sizeBytes: 1 });
  assert.ok(!Object.hasOwn(plainEntry, "platforms"));
  assert.throws(() => describeCatalogArtifacts(manifest, { sha256: "x", sizeBytes: 1, artifacts: nativeArtifacts("duckdb", "0.1.1", ["darwin-arm64"]) }), /needs its linux-x64 tarball/);
  assert.throws(() => describeCatalogArtifacts(manifest, { sha256: artifacts[1].sha256, sizeBytes: artifacts[1].sizeBytes, artifacts }), /top-level tarball must be the linux-x64 one/);
  assert.deepEqual(findCatalogRegressions({ plugins: [entry] }, [{ ...entry, platforms: { ...entry.platforms, "win32-x64": undefined } }]).length, 1);
});

test("a release of a native plugin is resumed with the platform tarballs it misses", () => {
  const assetNames = nativeArtifacts("duckdb", "0.1.1").map(({ tarballName }) => tarballName);
  assert.deepEqual(planReleaseAssets(null, assetNames), { action: "create", missing: assetNames });
  assert.deepEqual(planReleaseAssets({ assets: [{ name: assetNames[0] }] }, assetNames), { action: "upload", missing: assetNames.slice(1) });
  assert.deepEqual(planReleaseAssets({ assets: assetNames.map((name) => ({ name })) }, assetNames), { action: "exists", missing: [] });
  const names = { single: "duckdb-0.1.1.tar.gz", primary: assetNames[0], platforms: assetNames };
  assert.deepEqual(findPublishedTarballs({ assets: [{ name: "duckdb-0.1.1.tar.gz" }] }, names), ["duckdb-0.1.1.tar.gz"]);
  assert.deepEqual(findPublishedTarballs({ assets: [{ name: assetNames[2] }, { name: assetNames[0] }] }, names), [assetNames[0], assetNames[2]]);
  assert.equal(findPublishedTarballs({ assets: [{ name: assetNames[2] }] }, names), null, "without its linux-x64 tarball the release is not published");
  assert.equal(findPublishedTarballs(null, names), null);
});

test("release notes of a native plugin list every platform tarball", () => {
  const artifacts = nativeArtifacts("duckdb", "0.1.1");
  const manifest = { name: "duckdb", version: "0.1.1", nodes: [], permissions: {}, checksums: {} };
  const notes = renderReleaseNotes({ name: "duckdb", version: "0.1.1", tag: "duckdb-v0.1.1", ...artifacts[0], artifacts, manifest });
  for (const artifact of artifacts) assert.ok(notes.includes(`\`${artifact.tarballName}\` (${artifact.platform}) sha256 \`${artifact.sha256}\``), artifact.tarballName);
});

/** A tarball of the native fixture plugin with the given installed packages. */
function writeNativeTarball(scratchDirectory, tarballName, installed) {
  const pluginSource = Buffer.from("export default 1;\n");
  const manifest = { name: "demo", version: "1.0.0", command: "node", args: ["plugin.mjs"], checksums: { "plugin.mjs": sha256Hex(pluginSource) }, nodes: [] };
  const entries = [
    { path: "demo", type: "directory" },
    { path: "demo/plugin.mjs", type: "file", content: pluginSource },
    { path: "demo/graphrt-plugin.json", type: "file", content: Buffer.from(JSON.stringify(manifest)) },
    { path: "demo/package.json", type: "file", content: Buffer.from(JSON.stringify({ name: "demo", dependencies: { engine: "1.0.0" } })) },
    { path: "demo/package-lock.json", type: "file", content: Buffer.from(JSON.stringify(nativeLockfile())) },
  ];
  for (const [name, fields] of Object.entries(installed)) {
    entries.push({ path: `demo/node_modules/${name}/package.json`, type: "file", content: Buffer.from(JSON.stringify({ name, version: "1.0.0", ...fields })) });
  }
  const tarballPath = join(scratchDirectory, tarballName);
  writeFileSync(tarballPath, createTarGz(entries, { mtimeSeconds: 0 }));
  return tarballPath;
}

test("verification refuses a native plugin's tarball without its platform or without its binding", () => {
  withScratchDirectory((scratchDirectory) => {
    const linuxBinding = { "engine-linux-x64": { ...BINDINGS["linux-x64"], libc: ["glibc"] } };
    const platformTarball = writeNativeTarball(scratchDirectory, "demo-1.0.0-linux-x64.tar.gz", { engine: {}, ...linuxBinding });
    assert.equal(verifyTarball(platformTarball).platform, "linux-x64");
    const singleTarball = writeNativeTarball(scratchDirectory, "demo-1.0.0.tar.gz", { engine: {} });
    assert.throws(() => verifyTarball(singleTarball), /needs one tarball per platform/);
    const unbound = writeNativeTarball(scratchDirectory, "demo-1.0.0-darwin-arm64.tar.gz", { engine: {} });
    assert.throws(() => verifyTarball(unbound), /`engine` has no darwin-arm64 binding/);
    const foreign = writeNativeTarball(scratchDirectory, "demo-1.0.0-win32-x64.tar.gz", { engine: {}, ...linuxBinding });
    assert.throws(() => verifyTarball(foreign), /built for os linux.*not win32-x64/);
  });
});
