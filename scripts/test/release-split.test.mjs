import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { PACKED_FILE_NAME, TESTED_FILE_NAME, readPacked, readTested, sha256OfFile, writePacked, writeTested } from "../lib/release-split.mjs";

const COMMIT = "a".repeat(40);
const KNOWN = ["alpha", "beta"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

function withDirectory(body) {
  const directory = mkdtempSync(join(tmpdir(), "release-split-"));
  try {
    return body(directory);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** A packed plugin as packPlugin returns it, with a real tarball file (absolute paths, as the build job has them). */
function packedPlugin(directory, name, bytes = Buffer.from(`tarball of ${name}`)) {
  const tarballName = `${name}-1.0.0.tar.gz`;
  const tarballPath = join(directory, tarballName);
  writeFileSync(tarballPath, bytes);
  const artifact = { platform: null, tarballName, tarballPath, sha256: sha256(bytes), sizeBytes: bytes.length };
  return { name, version: "1.0.0", tag: `${name}-v1.0.0`, tarballName, tarballPath, sha256: artifact.sha256, sizeBytes: bytes.length, artifacts: [artifact], manifest: { name }, readmeText: null, settingsText: null };
}

function pack(directory, names = ["alpha"]) {
  return writePacked(directory, { commit: COMMIT, packedPlugins: names.map((name) => packedPlugin(directory, name)), skipped: [] });
}

test("a packed release round-trips: the keyholder gets absolute paths and the same plugins", () => withDirectory((directory) => {
  const { sha256: fileSha256 } = pack(directory, ["alpha", "beta"]);
  const read = readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: KNOWN });
  assert.deepEqual(read.packedPlugins.map(({ name }) => name), ["alpha", "beta"]);
  assert.equal(read.packedPlugins[0].tarballPath, join(directory, "alpha-1.0.0.tar.gz"));
  assert.equal(read.packedPlugins[0].artifacts[0].tarballPath, join(directory, "alpha-1.0.0.tar.gz"));
  assert.equal(JSON.parse(readFileSync(join(directory, PACKED_FILE_NAME), "utf8")).packed[0].tarballPath, "alpha-1.0.0.tar.gz", "the file holds relative paths");
}));

test("a tarball that was changed after packing is refused, even when it keeps its size", () => withDirectory((directory) => {
  const { sha256: fileSha256 } = pack(directory);
  writeFileSync(join(directory, "alpha-1.0.0.tar.gz"), Buffer.from("tarball of alphX"));
  assert.throws(() => readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: KNOWN }), /sha256 is not the one packed\.json says/);
}));

test("a packed.json that is not the one the build job described is refused, even if it is consistent with its tarballs", () => withDirectory((directory) => {
  const { sha256: fileSha256 } = pack(directory);
  const evil = packedPlugin(directory, "alpha", Buffer.from("evil"));
  writePacked(directory, { commit: COMMIT, packedPlugins: [evil], skipped: [] });
  assert.throws(() => readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: KNOWN }), /sha256 differs/);
}));

test("the expected sha256 must be given and well formed", () => withDirectory((directory) => {
  pack(directory);
  for (const bad of [undefined, "", "abc", "G".repeat(64)]) {
    assert.throws(() => readPacked(directory, { expectedSha256: bad, commit: COMMIT, knownNames: KNOWN }), /sha256 of packed\.json was not given/);
  }
}));

test("packed.json of another commit, with an unknown plugin or with a path out of the directory is refused", () => withDirectory((directory) => {
  const { sha256: fileSha256 } = pack(directory);
  assert.throws(() => readPacked(directory, { expectedSha256: fileSha256, commit: "b".repeat(40), knownNames: KNOWN }), /not the packed plugins of this commit/);
  assert.throws(() => readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: ["beta"] }), /not in this repository/);
  const document = JSON.parse(readFileSync(join(directory, PACKED_FILE_NAME), "utf8"));
  document.packed[0].artifacts[0].tarballPath = "../outside.tar.gz";
  writeFileSync(join(directory, PACKED_FILE_NAME), JSON.stringify(document));
  assert.throws(() => readPacked(directory, { expectedSha256: sha256OfFile(join(directory, PACKED_FILE_NAME)), commit: COMMIT, knownNames: KNOWN }), /leaves the output directory/);
}));

test("a missing tarball, a missing packed.json and a top-level tarball that is not an artifact are refused", () => withDirectory((directory) => {
  const { sha256: fileSha256 } = pack(directory);
  const document = JSON.parse(readFileSync(join(directory, PACKED_FILE_NAME), "utf8"));
  document.packed[0].sha256 = "0".repeat(64);
  writeFileSync(join(directory, PACKED_FILE_NAME), JSON.stringify(document));
  assert.throws(() => readPacked(directory, { expectedSha256: sha256OfFile(join(directory, PACKED_FILE_NAME)), commit: COMMIT, knownNames: KNOWN }), /top-level tarball is not one of its artifacts/);
  rmSync(join(directory, "alpha-1.0.0.tar.gz"));
  assert.throws(() => readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: KNOWN }), /sha256 differs|not in the artifact/);
  rmSync(join(directory, PACKED_FILE_NAME));
  assert.throws(() => readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: KNOWN }), /is missing/);
}));

test("writePacked refuses a tarball outside the output directory", () => withDirectory((directory) => {
  const outside = mkdtempSync(join(tmpdir(), "release-split-outside-"));
  try {
    const plugin = packedPlugin(outside, "alpha");
    assert.throws(() => writePacked(directory, { commit: COMMIT, packedPlugins: [plugin], skipped: [] }), /leaves the output directory/);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
}));

test("the test result is read as data: only known names, only this commit, and it must exist", () => withDirectory((directory) => {
  writeTested(directory, { commit: COMMIT, tested: KNOWN, passing: ["alpha", "alpha"], skipped: [{ name: "beta", reason: "tests failed" }, { name: "evil", reason: "x" }] });
  const read = readTested(join(directory, TESTED_FILE_NAME), { commit: COMMIT, knownNames: KNOWN });
  assert.deepEqual(read.passing, ["alpha"]);
  assert.deepEqual(read.skipped, [{ name: "beta", reason: "tests failed" }]);
  assert.throws(() => readTested(join(directory, TESTED_FILE_NAME), { commit: "b".repeat(40), knownNames: KNOWN }), /not the result of the tests/);
  writeTested(directory, { commit: COMMIT, tested: KNOWN, passing: ["../etc"], skipped: [] });
  assert.throws(() => readTested(join(directory, TESTED_FILE_NAME), { commit: COMMIT, knownNames: KNOWN }), /not in this repository/);
  writeFileSync(join(directory, TESTED_FILE_NAME), "not json");
  assert.throws(() => readTested(join(directory, TESTED_FILE_NAME), { commit: COMMIT, knownNames: KNOWN }), /not JSON/);
  assert.throws(() => readTested(join(directory, "missing.json"), { commit: COMMIT, knownNames: KNOWN }), /is missing/);
}));

test("fuzz: a single changed byte anywhere in packed.json or a tarball is always refused", () => withDirectory((directory) => {
  const { sha256: fileSha256 } = pack(directory, ["alpha", "beta"]);
  const targets = [PACKED_FILE_NAME, "alpha-1.0.0.tar.gz", "beta-1.0.0.tar.gz"];
  for (const target of targets) {
    const original = readFileSync(join(directory, target));
    for (let index = 0; index < original.length; index += 7) {
      const changed = Buffer.from(original);
      changed[index] ^= 0x01;
      writeFileSync(join(directory, target), changed);
      assert.throws(() => readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: KNOWN }), Error, `${target} byte ${index}`);
    }
    writeFileSync(join(directory, target), original);
  }
  mkdirSync(join(directory, "unused"), { recursive: true });
  assert.equal(readPacked(directory, { expectedSha256: fileSha256, commit: COMMIT, knownNames: KNOWN }).packedPlugins.length, 2);
}));

// The fake `npm` is a shell script, which Windows does not start; plugins are packed on Linux runners only.
test("npm output never reaches stdout of the process that packs: stdout stays the JSON result", { skip: process.platform === "win32" ? "the fake npm is a shell script, and plugins are packed on Linux runners only" : false }, () => withDirectory((directory) => {
  // A fake npm that prints what the real one prints to stdout, like `added 12 packages in 93ms`.
  const binDirectory = join(directory, "bin");
  mkdirSync(binDirectory);
  writeFileSync(join(binDirectory, "npm"), "#!/bin/sh\necho 'added 12 packages in 93ms'\nmkdir -p node_modules\n", { mode: 0o755 });
  const staged = join(directory, "staged");
  mkdirSync(staged);
  writeFileSync(join(staged, "package.json"), JSON.stringify({ name: "x", version: "1.0.0", dependencies: { left: "1.0.0" } }));
  writeFileSync(join(staged, "package-lock.json"), "{}");
  const libraryUrl = new URL("../lib/plugin-package.mjs", import.meta.url).href;
  const program = `import { installProductionDependencies } from ${JSON.stringify(libraryUrl)};\ninstallProductionDependencies(${JSON.stringify(staged)}, process.env);\nconsole.log(JSON.stringify({ ok: true }));`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", program], { encoding: "utf8", env: { ...process.env, PATH: `${binDirectory}:${process.env.PATH}` } });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { ok: true }, "stdout parses as JSON");
  assert.match(result.stderr, /added 12 packages/, "npm's output is still visible, on stderr");
}));

test("derived versions travel with packed.json: verified by sha256, only of known community plugins, paths inside the directory", () => withDirectory((directory) => {
  const derivedPath = join(directory, "derived");
  mkdirSync(derivedPath);
  const bytes = Buffer.from("derived tarball");
  const make = (overrides = {}) => ({ plugin: "acme-crm", version: "1.0.1", baseVersion: "1.0.0", tarballName: "acme-crm-1.0.1.tar.gz", tarballPath: join(derivedPath, "acme-crm-1.0.1.tar.gz"), sha256: sha256(bytes), sizeBytes: bytes.length, ...overrides });
  writeFileSync(join(derivedPath, "acme-crm-1.0.1.tar.gz"), bytes);
  const read = (expected, options = {}) => readPacked(directory, { expectedSha256: expected, commit: COMMIT, knownNames: KNOWN, knownCommunityNames: ["acme-crm"], ...options });
  const { sha256: fileSha256 } = writePacked(directory, { commit: COMMIT, packedPlugins: [packedPlugin(directory, "alpha")], skipped: [], derived: [make()] });
  const result = read(fileSha256);
  assert.deepEqual([...result.derived.keys()], ["acme-crm@1.0.1"]);
  assert.deepEqual(result.derived.get("acme-crm@1.0.1").bytes, bytes);
  assert.equal(result.packedPlugins.length, 1);
  // A packed.json with no derived list reads as none (the shape before this existed).
  const plain = pack(directory);
  assert.equal(readPacked(directory, { expectedSha256: plain.sha256, commit: COMMIT, knownNames: KNOWN }).derived.size, 0);
  // Changed bytes, an unknown plugin, a wrong name, a duplicate, a path out of the directory: all refused.
  const bad = {
    "a tarball changed after the build": () => { writePacked(directory, { commit: COMMIT, packedPlugins: [packedPlugin(directory, "alpha")], skipped: [], derived: [make()] }); writeFileSync(join(derivedPath, "acme-crm-1.0.1.tar.gz"), Buffer.from("derived tarball!")); return { options: {} }; },
    "a plugin that is not in the registry": () => ({ derived: [make({ plugin: "unknown", tarballName: "unknown-1.0.1.tar.gz" })], options: {} }),
    "a name that is not the plugin's and the version's": () => ({ derived: [make({ tarballName: "other-1.0.1.tar.gz" })], options: {} }),
    "the same version twice": () => ({ derived: [make(), make()], options: {} }),
    "a wrong sha256": () => ({ derived: [make({ sha256: "0".repeat(64) })], options: {} }),
    "a wrong size": () => ({ derived: [make({ sizeBytes: 3 })], options: {} }),
  };
  for (const [name, setup] of Object.entries(bad)) {
    writeFileSync(join(derivedPath, "acme-crm-1.0.1.tar.gz"), bytes);
    const prepared = setup();
    const written = writePacked(directory, { commit: COMMIT, packedPlugins: [packedPlugin(directory, "alpha")], skipped: [], derived: prepared.derived ?? [make()] });
    if (name === "a tarball changed after the build") writeFileSync(join(derivedPath, "acme-crm-1.0.1.tar.gz"), Buffer.from("derived tarball!"));
    assert.throws(() => read(written.sha256), Error, name);
  }
  writeFileSync(join(derivedPath, "acme-crm-1.0.1.tar.gz"), bytes);
  assert.throws(() => writePacked(directory, { commit: COMMIT, packedPlugins: [], skipped: [], derived: [make({ tarballPath: join(tmpdir(), "outside.tar.gz") })] }), /leaves the output directory/);
  const final = writePacked(directory, { commit: COMMIT, packedPlugins: [packedPlugin(directory, "alpha")], skipped: [], derived: [make()] });
  assert.equal(read(final.sha256).derived.size, 1);
  assert.throws(() => read(final.sha256, { knownCommunityNames: [] }), /not valid/, "without the registry's names nothing derived is accepted");
}));
