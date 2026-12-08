import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { REPO_ROOT } from "../plugins.mjs";
import { AUTO_UPDATE_LIMITS } from "../lib/auto-update-constants.mjs";
import {
  NotEligible, autoUpdateReason, checkAutoUpdates, checkLimits, compareParsed, compareUploadToSource, judgeCandidate, parseStableVersion, readApprovedSource, rewriteVersions, versionJumpAllowed,
} from "../lib/auto-update.mjs";
import { rebuildSubmittedPlugin } from "../lib/community-rebuild.mjs";


/** A seeded generator whose low bits are as good as its high ones (a plain LCG's are not). */
function seededRandom(seed) {
  let state = seed >>> 0;
  return (max) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), state | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return (((value ^ (value >>> 14)) >>> 0) % max);
  };
}

const file = (text, executable = false) => ({ content: Buffer.from(text), executable });
const json = (value, space = 2) => `${JSON.stringify(value, null, space)}\n`;

/** An approved source with the three files that carry a version and two that do not. */
function approvedSource(version = "1.0.0") {
  return new Map([
    ["graphrt-plugin.json", file(json({ name: "acme", version, description: `release ${version} of acme` }))],
    ["package.json", file(json({ name: "acme", version, dependencies: {} }))],
    ["package-lock.json", file(json({ name: "acme", version, lockfileVersion: 3, packages: { "": { name: "acme", version, dependencies: {} } } }))],
    ["definition.mjs", file("export default {};\n")],
    ["bin/run.sh", file("#!/bin/sh\n", true)],
  ]);
}

/** Upload entries (readTarGz shape) for a source, under `acme/`. */
function uploadFrom(files, extra = []) {
  return [...[...files].map(([path, { content, executable }]) => ({ path: `acme/${path}`, type: "file", content, mode: executable ? 0o755 : 0o644 })), ...extra];
}
const entry = (path, text, mode = 0o644) => ({ path: `acme/${path}`, type: "file", content: Buffer.from(text), mode });
const compare = (uploadEntries, approvedFiles = approvedSource(), from = "1.0.0", to = "1.0.1") => compareUploadToSource({ uploadEntries, pluginName: "acme", approvedFiles, from, to });

// ---- versions -------------------------------------------------------------------------------------------------------------------------------

test("a version is a plain stable X.Y.Z, compared as numbers, never as text", () => {
  for (const good of ["0.0.0", "1.2.3", "10.20.30", "1.10.0"]) assert.ok(parseStableVersion(good), good);
  for (const bad of ["01.2.3", "1.2", "1.2.3.4", "1.2.3-beta.1", "1.2.3+build", "v1.2.3", " 1.2.3", "1.2.3\n", "1.2.x", "", "1.2.-3", "1.2.3 ", "١.٢.٣", 7, null, undefined, "1.2.99999999999"]) {
    assert.equal(parseStableVersion(bad), null, String(bad));
  }
  assert.equal(compareParsed(parseStableVersion("1.10.0"), parseStableVersion("1.9.0")), 1);
  assert.equal(compareParsed(parseStableVersion("1.9.0"), parseStableVersion("1.10.0")), -1);
});

test("the version jump: a small patch step, the next minor or the next major, and nothing else", () => {
  const allowed = [["1.0.0", "1.0.1"], ["1.0.0", "1.0.10"], ["1.2.3", "1.2.13"], ["1.2.3", "1.3.0"], ["1.2.3", "1.3.10"], ["1.2.3", "2.0.0"], ["1.2.3", "2.0.10"]];
  const refused = [["1.0.0", "1.0.0"], ["1.0.1", "1.0.0"], ["1.0.0", "1.0.11"], ["1.2.3", "1.4.0"], ["1.2.3", "1.3.11"], ["1.2.3", "2.1.0"], ["1.2.3", "3.0.0"], ["1.2.3", "99.0.0"], ["1.2.3", "2.0.11"], ["1.9.0", "1.10.0x"], ["1.2.3", "1.2.3-beta.1"], ["1.2.3", "1.02.4"]];
  for (const [from, to] of allowed) assert.equal(versionJumpAllowed(from, to), true, `${from} -> ${to}`);
  for (const [from, to] of refused) assert.equal(versionJumpAllowed(from, to), false, `${from} -> ${to}`);
});

test("fuzz: the jump rule equals an independent model over thousands of pairs", () => {
  const random = seededRandom(42);
  const model = (a, b) => {
    const [a1, a2, a3] = a;
    const [b1, b2, b3] = b;
    if (b1 === a1 && b2 === a2) return b3 > a3 && b3 <= a3 + 10;
    if (b1 === a1 && b2 === a2 + 1) return b3 <= 10;
    if (b1 === a1 + 1) return b2 === 0 && b3 <= 10;
    return false;
  };
  for (let count = 0; count < 5000; count += 1) {
    const a = [random(4), random(4), random(15)];
    const b = [random(4), random(4), random(30)];
    assert.equal(versionJumpAllowed(a.join("."), b.join(".")), model(a, b), `${a} -> ${b}`);
  }
});

// ---- the rewrite ----------------------------------------------------------------------------------------------------------------------------

test("the rewrite changes the version values of the three files and nothing else, byte for byte", () => {
  const source = approvedSource();
  const rewritten = rewriteVersions(source, { from: "1.0.0", to: "1.0.1" });
  assert.equal(rewritten.get("graphrt-plugin.json").content.toString(), source.get("graphrt-plugin.json").content.toString().replace('"version": "1.0.0"', '"version": "1.0.1"'), "the description's own 1.0.0 stays");
  assert.match(rewritten.get("graphrt-plugin.json").content.toString(), /release 1\.0\.0 of acme/);
  assert.ok(rewritten.get("package-lock.json").content.toString().split('"version": "1.0.1"').length === 3, "the root and packages[''] of the lockfile");
  assert.deepEqual(rewritten.get("definition.mjs"), source.get("definition.mjs"));
  assert.equal(rewritten.get("bin/run.sh").executable, true);
  assert.notEqual(rewritten, source, "the source is not modified");
  assert.match(source.get("graphrt-plugin.json").content.toString(), /"version": "1.0.0"/);
});

test("the rewrite keeps whitespace, line endings, key order and a missing package.json version exactly", () => {
  const source = new Map([["graphrt-plugin.json", file('{\r\n\t"version"  :  "1.0.0" ,\r\n\t"name":"acme"\r\n}\r\n')], ["package.json", file('{"name":"acme"}')]]);
  const rewritten = rewriteVersions(source, { from: "1.0.0", to: "1.0.1" });
  assert.equal(rewritten.get("graphrt-plugin.json").content.toString(), '{\r\n\t"version"  :  "1.0.1" ,\r\n\t"name":"acme"\r\n}\r\n');
  assert.deepEqual(rewritten.get("package.json"), source.get("package.json"));
});

test("the rewrite refuses what it cannot be sure of: duplicate keys, a BOM, another version, a bad shape, an escape", () => {
  const attempt = (files) => () => rewriteVersions(new Map(files), { from: "1.0.0", to: "1.0.1" });
  const ok = ["graphrt-plugin.json", file(json({ name: "acme", version: "1.0.0" }))];
  assert.doesNotThrow(attempt([ok]));
  assert.throws(attempt([["graphrt-plugin.json", file('{"version":"1.0.0","version":"1.0.0"}')]]), NotEligible);
  assert.throws(attempt([["graphrt-plugin.json", file('{"a":{"x":1,"x":2},"version":"1.0.0"}')]]), NotEligible);
  assert.throws(attempt([["graphrt-plugin.json", file(`﻿${json({ version: "1.0.0" })}`)]]), NotEligible);
  assert.throws(attempt([["graphrt-plugin.json", file(json({ version: "1.0.9" }))]]), NotEligible);
  assert.throws(attempt([["graphrt-plugin.json", file(json({ name: "acme" }))]]), NotEligible);
  assert.throws(attempt([["graphrt-plugin.json", file(json({ version: 1 }))]]), NotEligible);
  assert.throws(attempt([["graphrt-plugin.json", file('{"version":"1\\u002e0.0"}')]]), NotEligible);
  assert.throws(attempt([ok, ["package.json", file(json({ version: "0.0.0" }))]]), NotEligible);
  assert.throws(attempt([ok, ["package-lock.json", file(json({ version: "1.0.0", packages: { "": { version: "2.0.0" } } }))]]), NotEligible);
  assert.throws(attempt([ok, ["package.json", file("{")]]), NotEligible);
  assert.throws(attempt([ok, ["package.json", file("[]")]]), NotEligible);
  assert.throws(attempt([ok, ["package.json", Object.assign(file(""), { content: Buffer.from([0xff, 0xfe, 0x7b]) })]]), NotEligible);
  assert.throws(attempt([["package.json", file(json({ version: "1.0.0" }))]]), NotEligible);
  assert.throws(() => rewriteVersions(new Map([ok]), { from: "1.0.0", to: "1.0.1-beta.1" }), NotEligible);
  assert.throws(() => rewriteVersions(new Map([ok]), { from: "1.0", to: "1.0.1" }), NotEligible);
});

// ---- the comparison -------------------------------------------------------------------------------------------------------------------------

test("an upload that is the approved source with the version rewritten is accepted", () => {
  const upload = uploadFrom(rewriteVersions(approvedSource(), { from: "1.0.0", to: "1.0.1" }));
  assert.deepEqual(compare(upload), { ok: true, problems: [] });
});

test("what writeReviewSource would not have committed does not matter: dotfiles, node_modules, a mode that only differs in bits other than execute", () => {
  const base = uploadFrom(rewriteVersions(approvedSource(), { from: "1.0.0", to: "1.0.1" }));
  const withNoise = [...base, entry(".npmrc", "//registry:_authToken=x"), entry(".env", "A=1"), entry("sub/.gitignore", "x"), entry("node_modules/left-pad/index.js", "evil"), entry("node_modules/.package-lock.json", "{}"), entry("node_modules", "")];
  assert.deepEqual(compare(withNoise), { ok: true, problems: [] });
  const modes = base.map((item) => ({ ...item, mode: item.path.endsWith("run.sh") ? 0o700 : 0o600 }));
  assert.equal(compare(modes).ok, true, "0600 and 0644 are the same file, 0700 and 0755 too");
});

test("everything else is a difference: an extra file, a missing file, a changed byte, the executable bit, a case-variant or unicode path", () => {
  const good = uploadFrom(rewriteVersions(approvedSource(), { from: "1.0.0", to: "1.0.1" }));
  const without = (path) => good.filter((item) => item.path !== `acme/${path}`);
  const replaced = (path, change) => good.map((item) => (item.path === `acme/${path}` ? { ...item, ...change } : item));
  const cases = {
    "an extra file": [...good, entry("extra.mjs", "x")],
    "an extra file in a directory": [...good, entry("lib/extra.mjs", "x")],
    "a case-variant path": [...good, entry("Definition.mjs", "export default {};\n")],
    "a unicode path": [...good, entry("définition.mjs", "x")],
    "a missing file": without("definition.mjs"),
    "a missing manifest": without("graphrt-plugin.json"),
    "a changed byte": replaced("definition.mjs", { content: Buffer.from("export default {} ;\n") }),
    "a changed byte in the manifest outside the version": replaced("graphrt-plugin.json", { content: Buffer.from(good.find((item) => item.path === "acme/graphrt-plugin.json").content.toString().replace("release", "RELEASE")) }),
    "an added executable bit": replaced("definition.mjs", { mode: 0o755 }),
    "a removed executable bit": replaced("bin/run.sh", { mode: 0o644 }),
    "the old version left in the manifest": replaced("graphrt-plugin.json", { content: approvedSource().get("graphrt-plugin.json").content }),
    "the lockfile's root version not rewritten": replaced("package-lock.json", { content: Buffer.from(good.find((item) => item.path === "acme/package-lock.json").content.toString().replace('"version": "1.0.1"', '"version": "1.0.0"')) }),
    "a trailing newline added": replaced("definition.mjs", { content: Buffer.from("export default {};\n\n") }),
    "an entry outside the directory": [...good, { path: "other/x.mjs", type: "file", content: Buffer.from("x"), mode: 0o644 }],
    "a directory entry with a different name": [...good, { path: "acme-evil/x", type: "file", content: Buffer.from("x"), mode: 0o644 }],
  };
  for (const [name, upload] of Object.entries(cases)) assert.equal(compare(upload).ok, false, name);
});

test("a problem is described with a fixed sentence and a printable path, never with content; a shape the rewrite refuses is a problem, not a throw", () => {
  const upload = [...uploadFrom(rewriteVersions(approvedSource(), { from: "1.0.0", to: "1.0.1" })), entry("secret\u0007‮.txt", "TOKEN=abc")];
  const result = compare(upload);
  assert.equal(result.ok, false);
  assert.ok(result.problems.every((line) => !line.includes("TOKEN") && /^[\x20-\x7e]*$/.test(line)), result.problems.join("|"));
  const bad = new Map(approvedSource());
  bad.set("graphrt-plugin.json", file('{"version":"1.0.0","version":"1.0.0"}'));
  assert.equal(compareUploadToSource({ uploadEntries: upload, pluginName: "acme", approvedFiles: bad, from: "1.0.0", to: "1.0.1" }).ok, false);
});

test("fuzz: the comparison accepts exactly what an independent model accepts, over thousands of random mutations", () => {
  const random = seededRandom(7);
  const expectedFiles = rewriteVersions(approvedSource(), { from: "1.0.0", to: "1.0.1" });
  const mutations = [
    (entries) => entries,
    (entries) => [...entries, entry(".hidden", "x")],
    (entries) => [...entries, entry("node_modules/x/index.js", "x")],
    (entries) => [...entries, entry(`extra-${random(5)}.txt`, "x")],
    (entries) => (entries.length === 0 ? entries : entries.filter((_, index) => index !== random(entries.length))),
    (entries) => { const copy = entries.map((item) => ({ ...item })); if (copy.length === 0) return copy; const item = copy[random(copy.length)]; item.content = Buffer.concat([item.content, Buffer.from(" ")]); return copy; },
    (entries) => { const copy = entries.map((item) => ({ ...item })); if (copy.length === 0) return copy; const item = copy[random(copy.length)]; item.mode ^= 0o111; return copy; },
    (entries) => { const copy = entries.map((item) => ({ ...item })); if (copy.length === 0) return copy; const item = copy[random(copy.length)]; item.mode = (item.mode & 0o111) | 0o600; return copy; },
  ];
  /** The reference: the files that count are those with no dot segment and not under node_modules, and they must equal the expected ones. */
  const reference = (entries) => {
    const counted = new Map();
    for (const item of entries) {
      const relative = item.path.slice("acme/".length);
      if (relative.split("/").some((segment) => segment.startsWith(".")) || relative === "node_modules" || relative.startsWith("node_modules/")) continue;
      counted.set(relative, item);
    }
    if (counted.size !== expectedFiles.size) return false;
    for (const [path, want] of expectedFiles) {
      const have = counted.get(path);
      if (!have || !have.content.equals(want.content) || ((have.mode & 0o111) !== 0) !== want.executable) return false;
    }
    return true;
  };
  let accepted = 0;
  for (let count = 0; count < 3000; count += 1) {
    let current = uploadFrom(expectedFiles);
    for (let step = 0; step < 1 + random(3); step += 1) current = mutations[random(mutations.length)](current);
    const model = reference(current);
    if (model) accepted += 1;
    assert.equal(compare(current).ok, model, `case ${count}`);
  }
  assert.ok(accepted > 100 && accepted < 2900, `the fuzz saw both outcomes (${accepted})`);
});

// ---- a real plugin with dependencies --------------------------------------------------------------------------------------------------------

test("a real plugin with dependencies: the rebuild of the rewritten source differs from the base in exactly four files, and the upload comparison holds", { skip: process.env.GRAPHRT_OFFLINE === "1" ? "offline" : false }, () => {
  const scratch = mkdtempSync(join(tmpdir(), "auto-update-real-"));
  try {
    const sourceDirectory = join(scratch, "v1.0.0");
    for (const path of execFileSync("git", ["ls-files", "-z", "--", "mysql"], { cwd: REPO_ROOT, encoding: "utf8" }).split("\0").filter(Boolean)) {
      const target = join(sourceDirectory, path.slice("mysql/".length));
      mkdirSync(dirname(target), { recursive: true });
      cpSync(join(REPO_ROOT, path), target);
    }
    const approved = readApprovedSource(sourceDirectory);
    execFileSync("git", ["init", "-q"], { cwd: sourceDirectory });
    const rewritten = rewriteVersions(approved, { from: "1.0.0", to: "1.0.1" });
    const nextDirectory = join(scratch, "v1.0.1");
    for (const [path, { content, executable }] of rewritten) {
      mkdirSync(dirname(join(nextDirectory, path)), { recursive: true });
      writeFileSync(join(nextDirectory, path), content, { mode: executable ? 0o755 : 0o644 });
    }
    execFileSync("git", ["init", "-q"], { cwd: nextDirectory });
    const build = (directory, name) => {
      execFileSync("git", ["add", "-A"], { cwd: directory });
      execFileSync("git", ["-c", "user.email=a@b.c", "-c", "user.name=t", "commit", "-q", "-m", "x"], { cwd: directory });
      mkdirSync(join(scratch, name), { recursive: true });
      return rebuildSubmittedPlugin({ pluginName: "mysql", sourceDirectory: directory, workDirectory: join(scratch, name) });
    };
    const before = build(sourceDirectory, "work-a");
    const after = build(nextDirectory, "work-b");
    const bytesOf = (entries) => new Map(entries.filter((item) => item.type === "file").map((item) => [item.path, item.content]));
    const [left, right] = [bytesOf(before), bytesOf(after)];
    assert.deepEqual([...left.keys()].sort(), [...right.keys()].sort(), "the same files");
    assert.ok(left.size > 100, `a plugin with dependencies (${left.size} files)`);
    const different = [...left.keys()].filter((path) => !left.get(path).equals(right.get(path))).sort();
    assert.deepEqual(different, ["mysql/graphrt-plugin.json", "mysql/node_modules/.package-lock.json", "mysql/package-lock.json", "mysql/package.json"]);
    const upload = [...rewritten].map(([path, { content, executable }]) => ({ path: `mysql/${path}`, type: "file", content, mode: executable ? 0o755 : 0o644 }));
    assert.deepEqual(compareUploadToSource({ uploadEntries: upload, pluginName: "mysql", approvedFiles: approved, from: "1.0.0", to: "1.0.1" }), { ok: true, problems: [] });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---- the approved source on disk ------------------------------------------------------------------------------------------------------------

test("an approved source directory is read as regular files only", () => {
  const scratch = mkdtempSync(join(tmpdir(), "auto-update-source-"));
  try {
    writeFileSync(join(scratch, "a.txt"), "a");
    mkdirSync(join(scratch, "d"));
    writeFileSync(join(scratch, "d", "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    const files = readApprovedSource(scratch);
    assert.deepEqual([...files.keys()], ["a.txt", "d/run.sh"]);
    assert.equal(files.get("d/run.sh").executable, true);
    assert.equal(files.get("a.txt").executable, false);
    assert.throws(() => readApprovedSource(scratch, { maxFiles: 1 }), NotEligible);
    execFileSync("ln", ["-s", "/etc/passwd", join(scratch, "link")]);
    assert.throws(() => readApprovedSource(scratch), NotEligible);
    assert.equal(existsSync(join(scratch, "link")), true);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---- the conditions -------------------------------------------------------------------------------------------------------------------------

const UPLOAD = "a".repeat(64);
const NEW_UPLOAD = "b".repeat(64);
const NOW = Date.parse("2026-12-08T12:00:00Z");

function candidate(overrides = {}) {
  const record = {
    schema: "graphrt.scan/1", sha256: NEW_UPLOAD, scanned_at: "2026-12-08T10:00:00Z", scanner: "2.1.0",
    report: { sha256: NEW_UPLOAD, verdict: "clean", findings: [], ruleset: "5.2", version: "1.0.1", plugin: "acme", complete: true, permissions_added: [] },
    compare: {
      approved_sha256: UPLOAD,
      comparison: { schema: 1, eligible: true, reasons: [], inherited: ["definition.mjs"], version_only: ["graphrt-plugin.json"], changed: [], new_files: [], removed: [], findings_new: [], findings_inherited: [], added: [], version: { from: "1.0.0", to: "1.0.1" } },
    },
  };
  return {
    submission: { name: "acme", version: "1.0.1", publisher: "acme-inc" },
    record, incomplete: [], published: { version: "1.0.0", uploadSha256: UPLOAD },
    registryEntry: { submission: "s1", publisher_slug: "acme-inc", tag: "v1.0.0", tarball_sha256: UPLOAD },
    state: { plugins: {} }, knownVersions: ["1.0.0"], publisherPluginNames: ["acme"], publisherRecentlyRejected: false,
    sourceDirectoryPresent: true, now: NOW, minimums: { ruleset: "5.0", scanner: "2.0.0" },
    ...overrides,
  };
}

test("a version-only update from a clear publisher, scanned recently by a new enough engine, is eligible", () => {
  assert.deepEqual(judgeCandidate(candidate()), { eligible: true, failed: [] });
});

test("every condition on its own sends the update to a person", () => {
  const record = (change) => { const value = candidate().record; change(value); return value; };
  const cases = {
    "the scan is incomplete (1)": [{ incomplete: ["the scan failed before it finished"] }, 1],
    "no comparison (2)": [{ record: record((value) => { delete value.compare; }) }, 2],
    "the comparison is not eligible (2)": [{ record: record((value) => { value.compare.comparison.eligible = false; value.compare.comparison.reasons = ["x"]; }) }, 2],
    "a changed file (2)": [{ record: record((value) => { value.compare.comparison.changed = ["definition.mjs"]; }) }, 2],
    "a new capability (2)": [{ record: record((value) => { value.compare.comparison.added = [{ group: "domain", item: "evil.example" }]; }) }, 2],
    "a new finding (2)": [{ record: record((value) => { value.compare.comparison.findings_new = [{ path: "a", findings: [{ code: "x", class: "review", message: "m" }] }]; }) }, 2],
    "a comparison with another archive (3)": [{ record: record((value) => { value.compare.approved_sha256 = "c".repeat(64); }) }, 2],
    "the registry pins another upload (3)": [{ registryEntry: { submission: "s1", publisher_slug: "acme-inc", tag: "v1.0.0", tarball_sha256: "d".repeat(64) } }, 3],
    "the approved version is not published (3)": [{ published: { version: "1.0.0", problem: "not released" } }, 3],
    "another publisher (4)": [{ submission: { name: "acme", version: "1.0.1", publisher: "evil-inc" } }, 4],
    "not a marketplace submission (11)": [{ registryEntry: { tag: "v1.0.0", tarball_sha256: UPLOAD, publisher_slug: "acme-inc" } }, 11],
    "no reviewed source (11)": [{ sourceDirectoryPresent: false }, 11],
    "a pre-release version (9)": [{ submission: { name: "acme", version: "1.0.1-beta.1", publisher: "acme-inc" } }, 9],
    "a version that is not greater (9)": [{ knownVersions: ["1.0.0", "1.0.1"] }, 9],
    "a version pending that is greater (9)": [{ knownVersions: ["1.0.0", "1.0.5"] }, 9],
    "a jump too large (9)": [{ submission: { name: "acme", version: "99.0.0", publisher: "acme-inc" }, record: record((value) => { value.report.version = "99.0.0"; value.compare.comparison.version.to = "99.0.0"; }) }, 9],
    "a malware yank of another version of the publisher (5)": [{ state: { plugins: { other: { yanked: { "1.0.0": "security:malware: osv MAL-1 in x@1" } } } }, publisherPluginNames: ["acme", "other"] }, 5],
    "the base version is yanked (5)": [{ state: { plugins: { acme: { yanked: { "1.0.0": "broken" } } } } }, 5],
    "a recent rejection (5)": [{ publisherRecentlyRejected: true }, 5],
    "the rejection is unknown (5)": [{ publisherRecentlyRejected: undefined }, 5],
    "the ruleset is too old (7)": [{ minimums: { ruleset: "6.0", scanner: "2.0.0" } }, 7],
    "the scanner is too old (7)": [{ minimums: { ruleset: "5.0", scanner: "2.2.0" } }, 7],
    "the minimums are not set (7)": [{ minimums: { ruleset: null, scanner: null } }, 7],
    "the record is too old (14)": [{ now: NOW + 80 * 60 * 60 * 1000 }, 14],
    "the record is from the future (14)": [{ now: NOW - 3 * 60 * 60 * 1000 }, 14],
    "the record's version is not the submission's (13)": [{ record: record((value) => { value.compare.comparison.version.from = "0.9.0"; }) }, 2],
  };
  for (const [name, [change, condition]] of Object.entries(cases)) {
    const result = judgeCandidate(candidate(change));
    assert.equal(result.eligible, false, name);
    assert.ok(result.failed.some((item) => item.condition === condition), `${name}: ${JSON.stringify(result.failed)}`);
    assert.ok(result.failed.every((item) => typeof item.why === "string" && /^[\x20-\x7e]*$/.test(item.why)), name);
  }
});

// ---- the file -------------------------------------------------------------------------------------------------------------------------------

function goodEntry(plugin = "acme", version = "1.0.1") {
  return {
    submission: "s2", upload_sha256: NEW_UPLOAD, base_version: "1.0.0", base_upload_sha256: UPLOAD, publisher_slug: "acme-inc", scan_sha256: "c".repeat(64),
    valid_until: "2026-12-15T12:00:00Z", reason: autoUpdateReason({ plugin, version, baseVersion: "1.0.0", uploadSha256: NEW_UPLOAD }),
  };
}
const known = new Set(["acme", "beta"]);

test("the file's grammar: exact fields, a template reason, a known third-party plugin, and no prototype tricks", () => {
  const good = checkAutoUpdates({ schema: 1, updates: { acme: { "1.0.1": goodEntry() } } }, { knownPlugins: known });
  assert.deepEqual(good.entries.map((item) => [item.plugin, item.version, item.validUntilMs]), [["acme", "1.0.1", Date.parse("2026-12-15T12:00:00Z")]]);
  const refused = (entryValue, version = "1.0.1", plugin = "acme") => checkAutoUpdates({ schema: 1, updates: { [plugin]: { [version]: entryValue } } }, { knownPlugins: known, officialNames: new Set(["beta"]) });
  const with_ = (change) => ({ ...goodEntry(), ...change });
  for (const [name, result] of Object.entries({
    "an extra field": refused(with_({ extra: 1 })),
    "a missing field": refused((() => { const value = goodEntry(); delete value.scan_sha256; return value; })()),
    "a reason that is not the template's": refused(with_({ reason: "all good" })),
    "a sha256 that is not one": refused(with_({ upload_sha256: "xyz" })),
    "a version that is not stable": refused(goodEntry("acme", "1.0.1-beta.1"), "1.0.1-beta.1"),
    "a version not greater than the base": refused({ ...goodEntry("acme", "1.0.0"), reason: autoUpdateReason({ plugin: "acme", version: "1.0.0", baseVersion: "1.0.0", uploadSha256: NEW_UPLOAD }) }, "1.0.0"),
    "valid_until that is not UTC": refused(with_({ valid_until: "2026-12-15" })),
    "a slug with a space": refused(with_({ publisher_slug: "a b" })),
    "an entry that is not an object": refused("x"),
    "a plugin that is not in the registry": refused(goodEntry(), "1.0.1", "unknown"),
    "a first-party plugin": refused(goodEntry("beta"), "1.0.1", "beta"),
  })) {
    assert.equal(result.entries.length, 0, name);
    assert.equal(result.ignored.length, 1, name);
  }
  for (const value of [null, [], "x", 1, { schema: 2, updates: {} }, { schema: 1 }, { schema: 1, updates: [] }]) assert.equal(checkAutoUpdates(value, { knownPlugins: known }).entries.length, 0);
});

test("the file never throws, whatever it holds, and honours its cap: thousands of random shapes", () => {
  const random = seededRandom(99);
  const words = ["acme", "beta", "__proto__", "constructor", "toString", "hasOwnProperty", "1.0.1", "1.0.0", "", "x".repeat(300), "\u0000", "a/b"];
  const value = (depth) => {
    const kind = random(depth > 3 ? 4 : 7);
    if (kind === 0) return null;
    if (kind === 1) return random(1000) - 500;
    if (kind === 2) return words[random(words.length)];
    if (kind === 3) return random(2) === 0;
    if (kind === 4) return Array.from({ length: random(3) }, () => value(depth + 1));
    return Object.fromEntries(Array.from({ length: random(5) }, () => [words[random(words.length)], value(depth + 1)]));
  };
  for (let count = 0; count < 4000; count += 1) {
    const parsed = random(3) === 0 ? { schema: 1, updates: value(0) } : value(0);
    const result = checkAutoUpdates(parsed, { knownPlugins: known, maxEntries: 5 });
    assert.ok(result.entries.length <= 5);
    assert.equal(Object.getPrototypeOf(Object.prototype), null);
  }
  const many = { schema: 1, updates: { acme: Object.fromEntries(Array.from({ length: 50 }, (_, index) => [`1.0.${index + 1}`, goodEntry("acme", `1.0.${index + 1}`)])) } };
  const result = checkAutoUpdates(many, { knownPlugins: known, maxEntries: 10 });
  assert.ok(result.entries.length <= 10 && result.problems.length === 1);
  assert.equal({}.polluted, undefined);
});

// ---- limits ---------------------------------------------------------------------------------------------------------------------------------

test("the limits are counted over the last 24 hours from the history, closed pull requests included", () => {
  const hour = 60 * 60 * 1000;
  const history = (...items) => items.map(([plugin, publisher, hoursAgo]) => ({ plugin, publisher, at: NOW - hoursAgo * hour }));
  const run = (past, added, extra = {}) => checkLimits({ history: history(...past), added, now: NOW, ...extra });
  assert.equal(run([], [{ plugin: "acme", publisher: "p" }]).ok, true);
  assert.equal(run([["acme", "p", 3]], [{ plugin: "acme", publisher: "p" }]).ok, false, "one per plugin per day");
  assert.equal(run([["acme", "p", 25]], [{ plugin: "acme", publisher: "p" }]).ok, true, "yesterday does not count");
  assert.equal(run([["a", "p", 1], ["b", "p", 2], ["c", "p", 3]], [{ plugin: "d", publisher: "p" }]).ok, false, "three per publisher");
  assert.equal(run(Array.from({ length: 10 }, (_, index) => [`x${index}`, `q${index}`, 1]), [{ plugin: "y", publisher: "z" }]).ok, false, "ten in total");
  assert.equal(run([], [{ plugin: "acme", publisher: "p" }], { consecutive: new Map([["acme", 5]]) }).ok, false, "five in a row, then a person");
  assert.equal(run([], [{ plugin: "acme", publisher: "p" }], { consecutive: new Map([["acme", 4]]) }).ok, true);
  assert.equal(run([["a", "p", 1], ["b", "p", 2]], [{ plugin: "c", publisher: "p" }]).alerts.length > 0, true, "an alert at 70 percent");
  assert.equal(run([["a", "p", -5]], [{ plugin: "a", publisher: "p" }]).ok, true, "a date in the future is not history");
  assert.equal(AUTO_UPDATE_LIMITS.perPluginPerDay, 1);
});

test("the constants file holds every number and the minimums start unset, so the path fails closed", async () => {
  const constants = await import("../lib/auto-update-constants.mjs");
  assert.equal(constants.MINIMUM_SCAN_VERSIONS.ruleset, null);
  assert.equal(constants.MINIMUM_SCAN_VERSIONS.scanner, null);
  assert.equal(Object.isFrozen(constants.AUTO_UPDATE_LIMITS), true);
  assert.equal(readFileSync(join(REPO_ROOT, "scripts", "lib", "auto-update-constants.mjs"), "utf8").includes("community-auto-updates.json"), true);
});
