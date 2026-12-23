import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { REPO_ROOT } from "../plugins.mjs";

/** The rebuild runs `npm ci` and `ln`, and reads the executable bit of a file: it is a job of the Linux runners, and Windows has neither `ln` nor that bit. */
const LINUX_TOOLING_ONLY = process.platform === "win32" ? "rebuilds run on Linux runners only: Windows has no executable bit and no `ln`, and `npm` is not a program `spawnSync` starts there" : false;
import { AUTO_UPDATE_LIMITS, MINIMUM_SCAN_VERSIONS } from "../lib/auto-update-constants.mjs";
import {
  NotEligible, autoUpdateReason, checkAutoUpdates, checkLimits, compareParsed, compareUploadToSource, judgeCandidate, parseRuleset, parseScanner, parseStableVersion, publisherWasRecentlyRejected, readApprovedSource, rewriteVersions, scanIsNewEnough, versionJumpAllowed,
} from "../lib/auto-update.mjs";
import { checkScanRecord } from "../lib/scan-gate.mjs";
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

test("the contents of node_modules and the mode bits other than execute do not matter; they are the only things that do not", () => {
  const base = uploadFrom(rewriteVersions(approvedSource(), { from: "1.0.0", to: "1.0.1" }));
  const withDependencies = [...base, entry("node_modules/left-pad/index.js", "evil"), entry("node_modules/.bin/x", "y"), entry("node_modules/.package-lock.json", "{}"), { path: "acme/node_modules", type: "directory" }, { path: "acme", type: "directory" }, { path: "acme/bin", type: "directory" }];
  assert.deepEqual(compare(withDependencies), { ok: true, problems: [] }, "node_modules is installed again from the lockfile this comparison proves unchanged; a directory the source's files live in is fine");
  const modes = base.map((item) => ({ ...item, mode: item.path.endsWith("run.sh") ? 0o700 : 0o600 }));
  assert.equal(compare(modes).ok, true, "0600 and 0644 are the same file, 0700 and 0755 too");
});

test("anything in the new upload that the approved source does not have makes it not eligible, what the review filter drops included (P2 of the review of PR 210)", () => {
  const base = uploadFrom(rewriteVersions(approvedSource(), { from: "1.0.0", to: "1.0.1" }));
  const cases = {
    "a .env": entry(".env", "A=1"),
    "a .npmrc": entry(".npmrc", "//registry:_authToken=x"),
    "a dotfile that code can import": entry(".hidden.mjs", "export default 1;"),
    "a dotfile in a directory": entry("sub/.gitignore", "x"),
    "a file in a dot directory": entry(".config/x.json", "{}"),
    "an empty directory": { path: "acme/data", type: "directory" },
    "a nested empty directory": { path: "acme/bin/cache", type: "directory" },
    "an entry that is not a file or a directory": { path: "acme/link", type: "symlink", content: Buffer.alloc(0), mode: 0o777 },
  };
  for (const [name, extra] of Object.entries(cases)) {
    const result = compare([...base, extra]);
    assert.equal(result.ok, false, name);
    assert.ok(result.problems.length > 0 && result.problems.every((line) => /^[\x20-\x7e]*$/.test(line)), name);
  }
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
  /** The reference: every file counts except the contents of node_modules, and they must equal the expected ones exactly. */
  const reference = (entries) => {
    const counted = new Map();
    for (const item of entries) {
      const relative = item.path.slice("acme/".length);
      if (relative === "node_modules" || relative.startsWith("node_modules/")) continue;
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

test("a real plugin with dependencies: the rebuild of the rewritten source differs from the base in exactly four files, and the upload comparison holds", { skip: process.env.GRAPHRT_OFFLINE === "1" ? "offline" : LINUX_TOOLING_ONLY }, () => {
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

test("an approved source directory is read as regular files only", { skip: LINUX_TOOLING_ONLY }, () => {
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

const FIXTURES = join(dirname(fileURLToPath(import.meta.url)), "fixtures");
const readFixture = (name) => JSON.parse(readFileSync(join(FIXTURES, name), "utf8"));
/** The scan records the marketplace scanners wrote (fixtures/README.md): 0.6.1 (no `engine`) and the real 0.7.0 ones. */
const LIVE_RECORD = readFixture("scan-0.6.1-update-version-only.json");
const REAL_RECORD = readFixture("scan-0.7.0-update-version-only.json");
const UPLOAD = REAL_RECORD.compare.approved_sha256;
const NEW_UPLOAD = REAL_RECORD.sha256;
const PLUGIN = REAL_RECORD.report.plugin;
/** An hour after the real scan. */
const NOW = Date.parse(REAL_RECORD.scanned_at) + 3600_000;
const MINIMUMS = { ruleset: 1, scanner: "0.7.0", engineRevs: [REAL_RECORD.engine.rev] };
const MAX_RECORD_AGE = AUTO_UPDATE_LIMITS.recordMaxAgeToOpenMs;

function freshRecord() {
  return structuredClone(REAL_RECORD);
}

function candidate(overrides = {}) {
  return {
    submission: { name: PLUGIN, version: "1.0.1", publisher: "acme-inc" },
    record: freshRecord(), sha256: NEW_UPLOAD, published: { version: "1.0.0", uploadSha256: UPLOAD },
    registryEntry: { submission: "s1", publisher_slug: "acme-inc", tag: "v1.0.0", tarball_sha256: UPLOAD },
    state: { plugins: {} }, knownVersions: ["1.0.0"], publisherPluginNames: [PLUGIN], publisherRecentlyRejected: false,
    sourceDirectoryPresent: true, now: NOW, maxRecordAgeMs: MAX_RECORD_AGE, minimums: MINIMUMS,
    ...overrides,
  };
}

test("the real 0.6.1 record has no engine field, so it is too old for the path whatever the minimums say", () => {
  assert.equal(Object.hasOwn(LIVE_RECORD, "engine"), false);
  assert.equal(scanIsNewEnough(LIVE_RECORD, { ruleset: 0, scanner: "0.0.1", engineRevs: [REAL_RECORD.engine.rev] }), false);
  const result = judgeCandidate({ ...candidate(), record: structuredClone(LIVE_RECORD), sha256: LIVE_RECORD.sha256, now: Date.parse(LIVE_RECORD.scanned_at) + 3600_000 });
  assert.equal(result.eligible, false);
  assert.ok(result.failed.some((item) => item.condition === 7));
});

test("a record is eligible when it is the real record of a version-only update from a scanner that writes `engine`, read by the queue's own checks", () => {
  const checked = checkScanRecord(freshRecord(), { sha256: NEW_UPLOAD, now: new Date(NOW) });
  assert.deepEqual(checked.incomplete, [], "the record is complete");
  assert.equal(parseRuleset(LIVE_RECORD.report.ruleset), 1, LIVE_RECORD.report.ruleset);
  assert.deepEqual(parseScanner(LIVE_RECORD.scanner), { major: 0, minor: 6, patch: 1 }, LIVE_RECORD.scanner);
  assert.deepEqual(parseScanner(freshRecord().scanner), { major: 0, minor: 7, patch: 0 });
  assert.deepEqual(judgeCandidate(candidate()), { eligible: true, failed: [] });
});

test("the minimum ruleset and scanner work on the real formats, and fail closed on anything else", () => {
  const record = (change) => { const value = freshRecord(); change(value); return value; };
  const newEnough = (value, minimums = MINIMUMS) => scanIsNewEnough(value, minimums);
  const min = (change) => ({ ...MINIMUMS, ...change });
  assert.equal(newEnough(freshRecord()), true);
  assert.equal(newEnough(freshRecord(), min({ ruleset: 1, scanner: "0.7.1" })), false, "the scanner is older than the minimum");
  assert.equal(newEnough(freshRecord(), min({ ruleset: 2, scanner: "0.7.0" })), false, "the ruleset is older than the minimum");
  assert.equal(newEnough(freshRecord(), min({ ruleset: 0, scanner: "0.1.0" })), true);
  assert.equal(newEnough(record((value) => { value.scanner = "graphrt-marketplace-scanner/0.7.0+rules.0123456789ab"; })), true, "a newer scanner");
  assert.equal(newEnough(record((value) => { value.scanner = "graphrt-marketplace-scanner/0.7.0"; })), true, "without the rules hash");
  assert.equal(newEnough(record((value) => { value.scanner = "graphrt-marketplace-scanner/0.6.1+rules.0123456789ab"; })), false, "a scanner before 0.7.0");
  assert.equal(newEnough(record((value) => { value.scanner = "graphrt-marketplace-scanner/0.10.0+rules.0123456789ab"; }), min({ ruleset: 1, scanner: "0.9.0" })), true, "0.10 is greater than 0.9: numbers, not text");
  assert.equal(newEnough(record((value) => { value.report.ruleset = "plugin-scan/2"; value.engine.ruleset = "plugin-scan/2"; }), min({ ruleset: 2, scanner: "0.7.0" })), true);
  assert.equal(newEnough(record((value) => { value.report.ruleset = "plugin-scan/10"; value.engine.ruleset = "plugin-scan/10"; }), min({ ruleset: 9, scanner: "0.7.0" })), true, "10 is greater than 9");
  for (const bad of ["scanner/0.5.0", "0.7.0", "graphrt-marketplace-scanner/0.7", "graphrt-marketplace-scanner/0.7.0+rules.", "graphrt-marketplace-scanner/0.7.0-beta", "graphrt-marketplace-scanner/00.7.0", "other/0.7.0", "", null, 7]) {
    assert.equal(newEnough(record((value) => { value.scanner = bad; })), false, `scanner ${String(bad)}`);
  }
  for (const bad of ["1", "plugin-scan/", "plugin-scan/-1", "plugin-scan/1.5", "plugin-scan/x", "plugin/1", "", null, 1]) {
    assert.equal(newEnough(record((value) => { value.report.ruleset = bad; value.engine.ruleset = bad; })), false, `ruleset ${String(bad)}`);
  }
  for (const [name, change] of Object.entries({
    "no engine": (value) => { delete value.engine; },
    "an engine that is not an object": (value) => { value.engine = "0.12.1"; },
    "an engine without a revision": (value) => { delete value.engine.rev; },
    "a revision that is not hex": (value) => { value.engine.rev = "main"; },
    "an engine ruleset that is not the report's": (value) => { value.engine.ruleset = "plugin-scan/2"; },
    "a report schema that is not a number": (value) => { value.engine.report_schema = "1"; },
    "another comparison schema": (value) => { value.engine.comparison_schema = 2; },
    "an engine without a name": (value) => { value.engine.name = ""; },
  })) assert.equal(newEnough(record(change)), false, name);
  assert.equal(newEnough(freshRecord(), min({ engineRevs: ["a".repeat(40)] })), false, "an engine revision that is not on the list is not used");
  assert.equal(newEnough(freshRecord(), min({ engineRevs: [] })), false, "an empty list");
  assert.equal(newEnough(freshRecord(), min({ engineRevs: null })), false);
  assert.equal(newEnough(freshRecord(), min({ engineRevs: ["not a hash"] })), false);
  assert.equal(newEnough(freshRecord(), { ruleset: 1, scanner: "0.7.0" }), false, "a minimum without the list");
  assert.equal(newEnough(freshRecord(), min({ engineRevs: ["a".repeat(40), REAL_RECORD.engine.rev] })), true, "a list with more than one revision");
  assert.equal(newEnough(freshRecord(), MINIMUM_SCAN_VERSIONS), true, "the minimums of the constants accept the real 0.7.0 record");
  for (const bad of [{ ruleset: null, scanner: null }, { ruleset: 1, scanner: null }, { ruleset: null, scanner: "0.7.0" }, { ruleset: "1", scanner: "0.7.0" }, { ruleset: 1.5, scanner: "0.7.0" }, min({ ruleset: 1, scanner: "0.7" }), { ruleset: -1, scanner: "0.7.0" }, {}, null, undefined, []]) {
    if (bad && Object.keys(bad).length > 0) assert.equal(scanIsNewEnough(freshRecord(), { ...MINIMUMS, ...bad }), false, JSON.stringify(bad));
    assert.equal(scanIsNewEnough(freshRecord(), bad), false, JSON.stringify(bad));
  }
});

test("every condition on its own sends the update to a person", () => {
  const record = (change) => { const value = candidate().record; change(value); return value; };
  const cases = {
    "the scan is incomplete (1)": [{ record: record((value) => { value.failure = "the scan stopped"; }) }, 2],
    "the record is about another archive (1)": [{ sha256: "e".repeat(64) }, 1],
    "the record was rejected (1)": [{ record: record((value) => { value.report.verdict = "reject"; }) }, 1],
    "a feed that was stale (2)": [{ record: record((value) => { value.feeds[0].stale = true; }) }, 2],
    "no comparison (2)": [{ record: record((value) => { delete value.compare; }) }, 2],
    "the comparison is not eligible (2)": [{ record: record((value) => { value.compare.comparison.eligible = false; value.compare.comparison.reasons = ["x"]; }) }, 2],
    "a changed file (2)": [{ record: record((value) => { value.compare.comparison.changed = ["definition.mjs"]; }) }, 2],
    "a new capability (2)": [{ record: record((value) => { value.compare.comparison.added = [{ group: "domain", item: "evil.example" }]; }) }, 2],
    "a new finding (2)": [{ record: record((value) => { value.compare.comparison.findings_new = [{ path: "a", findings: [{ code: "x", class: "review", message: "m" }] }]; }) }, 2],
    "a comparison with another archive (2)": [{ record: record((value) => { value.compare.approved_sha256 = "c".repeat(64); }) }, 2],
    "the registry pins another upload (3)": [{ registryEntry: { submission: "s1", publisher_slug: "acme-inc", tag: "v1.0.0", tarball_sha256: "d".repeat(64) } }, 3],
    "the approved version is not published (3)": [{ published: { version: "1.0.0", problem: "not released" } }, 3],
    "no approved version at all (3)": [{ published: null, registryEntry: null }, 3],
    "another publisher (4)": [{ submission: { name: PLUGIN, version: "1.0.1", publisher: "evil-inc" } }, 4],
    "not a marketplace submission (11)": [{ registryEntry: { tag: "v1.0.0", tarball_sha256: UPLOAD, publisher_slug: "acme-inc" } }, 11],
    "no reviewed source (11)": [{ sourceDirectoryPresent: false }, 11],
    "a version that is not greater (9)": [{ knownVersions: ["1.0.0", "1.0.1"] }, 9],
    "a version pending that is greater (9)": [{ knownVersions: ["1.0.0", "1.0.5"] }, 9],
    "no known version (9)": [{ knownVersions: [] }, 9],
    "a jump too large (9)": [{ submission: { name: PLUGIN, version: "99.0.0", publisher: "acme-inc" }, record: record((value) => { value.report.version = "99.0.0"; value.compare.comparison.version.to = "99.0.0"; }) }, 9],
    "a malware yank of another version of the publisher (5)": [{ state: { plugins: { other: { yanked: { "1.0.0": "security:malware: osv MAL-1 in x@1" } } } }, publisherPluginNames: [PLUGIN, "other"] }, 5],
    "the base version is yanked (5)": [{ state: { plugins: { [PLUGIN]: { yanked: { "1.0.0": "broken" } } } } }, 5],
    "a recent rejection (5)": [{ publisherRecentlyRejected: true }, 5],
    "the plugin is not in the publisher's list (5)": [{ publisherPluginNames: ["other"] }, 5],
    "the ruleset is too old (7)": [{ minimums: { ...MINIMUMS, ruleset: 2 } }, 7],
    "the scanner is too old (7)": [{ minimums: { ...MINIMUMS, scanner: "0.8.0" } }, 7],
    "an engine revision that is not on the list (7)": [{ minimums: { ...MINIMUMS, engineRevs: ["a".repeat(40)] } }, 7],
    "a record without engine (7)": [{ record: record((value) => { delete value.engine; }) }, 7],
    "the minimums are not set (7)": [{ minimums: { ruleset: null, scanner: null, engineRevs: null } }, 7],
    "a record that is too old (14)": [{ now: NOW + 80 * 60 * 60 * 1000 }, 14],
    "a record from the future (14)": [{ now: NOW - 3 * 60 * 60 * 1000 }, 14],
    "the comparison is about another new version (13)": [{ record: record((value) => { value.compare.comparison.version.from = "0.9.0"; }) }, 2],
  };
  for (const [name, [change, condition]] of Object.entries(cases)) {
    const result = judgeCandidate(candidate(change));
    assert.equal(result.eligible, false, name);
    assert.ok(result.failed.some((item) => item.condition === condition), `${name}: ${JSON.stringify(result.failed)}`);
    assert.ok(result.failed.every((item) => typeof item.why === "string" && /^[\x20-\x7e]*$/.test(item.why)), name);
  }
});

/** The values a mutation puts in place of an input: none of them is a good input. */
const BAD_VALUES = [undefined, null, "x", "", 0, -1, NaN, Infinity, true, false, [], {}, [1], [null], { x: 1 }, () => 1];
const sameValue = (left, right) => { try { assert.deepStrictEqual(left, right); return true; } catch { return false; } };

test("missing or malformed input is never eligible: every key removed, every key replaced by every bad value (P1 of the review of PR 210)", () => {
  const original = candidate();
  assert.equal(judgeCandidate(original).eligible, true);
  const keys = Object.keys(original);
  assert.ok(keys.length >= 13, "the harness covers every input");
  let tried = 0;
  for (const key of keys) {
    const removed = { ...original };
    delete removed[key];
    assert.equal(judgeCandidate(removed).eligible, false, `${key} removed`);
    for (const value of BAD_VALUES) {
      if (sameValue(value, original[key])) continue;
      tried += 1;
      assert.equal(judgeCandidate({ ...original, [key]: value }).eligible, false, `${key} = ${String(value)}`);
    }
  }
  for (const value of [undefined, null, "x", 0, [], () => 1]) assert.equal(judgeCandidate(value).eligible, false, `the whole input = ${String(value)}`);
  assert.ok(tried > 150);
  // The nested inputs: any one field of the submission, of the record's report and of the state removed or broken.
  for (const field of ["name", "version", "publisher"]) {
    for (const value of [undefined, null, "", 7, [], {}]) assert.equal(judgeCandidate({ ...original, submission: { ...original.submission, [field]: value } }).eligible, false, `submission.${field}`);
  }
  for (const value of [undefined, null, "x", 7, []]) {
    assert.equal(judgeCandidate({ ...original, record: { ...original.record, report: value } }).eligible, false, "record.report");
    assert.equal(judgeCandidate({ ...original, state: { plugins: value } }).eligible, false, "state.plugins");
  }
  // None of it throws.
  assert.doesNotThrow(() => judgeCandidate({ ...original, record: { report: { findings: [] }, compare: { comparison: { version: 1 } } } }));
});

test("fuzz: a random mutation of the input is never eligible unless it is the original", () => {
  const original = candidate();
  const random = seededRandom(2026);
  const keys = Object.keys(original);
  for (let count = 0; count < 3000; count += 1) {
    const mutated = { ...original };
    for (let step = 0; step < 1 + random(3); step += 1) {
      const key = keys[random(keys.length)];
      if (random(2) === 0) delete mutated[key];
      else mutated[key] = BAD_VALUES[random(BAD_VALUES.length)];
    }
    const changed = keys.some((key) => !sameValue(mutated[key], original[key]));
    if (changed) assert.equal(judgeCandidate(mutated).eligible, false, `mutation ${count}`);
  }
});

// ---- the publisher's recent rejections ------------------------------------------------------------------------------------------------------

test("a publisher is recently rejected when a submission record of theirs says rejected inside the window; anything unreadable counts as rejected", () => {
  const day = 24 * 60 * 60 * 1000;
  const at = (days) => new Date(NOW - days * day).toISOString().replace(/\.\d+Z$/, "Z");
  const run = (records, extra = {}) => publisherWasRecentlyRejected({ records, publisher: "acme-inc", now: NOW, windowMs: AUTO_UPDATE_LIMITS.publisherFlagWindowMs, ...extra });
  assert.equal(run([]), false);
  assert.equal(run([{ publisher: "acme-inc", status: "approved", updated_at: at(1) }]), false, "an approval is not a rejection");
  assert.equal(run([{ publisher: "other", status: "rejected", updated_at: at(1) }]), false, "another publisher's rejection");
  assert.equal(run([{ publisher: "acme-inc", status: "rejected", updated_at: at(40) }]), false, "older than 30 days");
  assert.equal(run([{ publisher: "acme-inc", status: "rejected", updated_at: at(29) }]), true);
  assert.equal(run([{ publisher: "acme-inc", status: "rejected", updated_at: at(40) }, { publisher: "acme-inc", status: "rejected", updated_at: at(2) }]), true);
  assert.equal(run([{ publisher: "acme-inc", status: "rejected" }]), true, "no time: counts");
  assert.equal(run([{ publisher: "acme-inc", status: "rejected", updated_at: "last week" }]), true, "an unreadable time: counts");
  assert.equal(run([{ publisher: "acme-inc", status: "rejected", updated_at: at(-1) }]), true, "a time in the future: counts");
  for (const bad of [undefined, null, "x", {}, [null], ["x"]]) assert.equal(run(bad), true, String(bad));
  for (const extra of [{ publisher: "" }, { publisher: undefined }, { now: NaN }, { now: undefined }, { windowMs: 0 }, { windowMs: undefined }]) assert.equal(run([], extra), true, JSON.stringify(extra));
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
  const run = (past, added, extra = {}) => checkLimits({ history: history(...past), added, consecutive: new Map(), now: NOW, limits: AUTO_UPDATE_LIMITS, ...extra });
  assert.equal(run([], [{ plugin: "acme", publisher: "p" }]).ok, true);
  assert.equal(run([["acme", "p", 3]], [{ plugin: "acme", publisher: "p" }]).ok, false, "one per plugin per day");
  assert.equal(run([["acme", "p", 25]], [{ plugin: "acme", publisher: "p" }]).ok, true, "yesterday does not count");
  assert.equal(run([["a", "p", 1], ["b", "p", 2], ["c", "p", 3]], [{ plugin: "d", publisher: "p" }]).ok, false, "three per publisher");
  assert.equal(run(Array.from({ length: 10 }, (_, index) => [`x${index}`, `q${index}`, 1]), [{ plugin: "y", publisher: "z" }]).ok, false, "ten in total");
  assert.equal(run([], [{ plugin: "acme", publisher: "p" }], { consecutive: new Map([["acme", 5]]) }).ok, false, "five in a row, then a person");
  assert.equal(run([], [{ plugin: "acme", publisher: "p" }], { consecutive: new Map([["acme", 4]]) }).ok, true);
  assert.equal(run([["a", "p", 1], ["b", "p", 2]], [{ plugin: "c", publisher: "p" }]).alerts.length > 0, true, "an alert at 70 percent");
  assert.equal(run([["a", "p", -5], ["b", "p", -6], ["c", "p", -7]], [{ plugin: "d", publisher: "p" }]).ok, false, "a history item dated in the future counts: it is inside the window");
  assert.equal(AUTO_UPDATE_LIMITS.perPluginPerDay, 1);
});

test("missing or malformed input to the limits is never ok: no history is not 'no history', and a missing clock does not turn the limits off (P1 of the review of PR 210)", () => {
  const hour = 60 * 60 * 1000;
  // Twenty updates in the last day: with a good clock the limits are exceeded.
  const crowded = { history: Array.from({ length: 20 }, (_, index) => ({ plugin: `p${index}`, publisher: `q${index}`, at: NOW - hour })), added: [{ plugin: "new", publisher: "r" }], consecutive: new Map(), now: NOW, limits: AUTO_UPDATE_LIMITS };
  assert.equal(checkLimits(crowded).ok, false);
  for (const value of [undefined, null, "x", NaN, Infinity, [], {}, true]) assert.equal(checkLimits({ ...crowded, now: value }).ok, false, `now = ${String(value)}`);
  const quiet = { history: [{ plugin: "a", publisher: "b", at: NOW - hour }], added: [{ plugin: "acme", publisher: "p" }], consecutive: new Map(), now: NOW, limits: AUTO_UPDATE_LIMITS };
  assert.equal(checkLimits(quiet).ok, true);
  const valid = { history: [[]], consecutive: [new Map([["a", 0]])] };
  for (const key of Object.keys(quiet)) {
    const removed = { ...quiet };
    delete removed[key];
    assert.equal(checkLimits(removed).ok, false, `${key} removed`);
    for (const value of BAD_VALUES) {
      if (sameValue(value, quiet[key]) || (valid[key] ?? []).some((good) => sameValue(good, value)) || (key === "now" && Number.isFinite(value))) continue;
      assert.equal(checkLimits({ ...quiet, [key]: value }).ok, false, `${key} = ${String(value)}`);
    }
  }
  for (const item of [{ plugin: "a", publisher: "b" }, { plugin: "a", publisher: "b", at: "now" }, { plugin: "a", publisher: "b", at: NaN }, { plugin: "", publisher: "b", at: 1 }, null, "x"]) {
    assert.equal(checkLimits({ ...quiet, history: [item] }).ok, false, `history item ${JSON.stringify(item)}`);
  }
  assert.equal(checkLimits({ ...quiet, added: [] }).ok, false, "nothing added is not an answer");
  assert.equal(checkLimits({ ...quiet, consecutive: new Map([["acme", -1]]) }).ok, false);
  assert.equal(checkLimits({ ...quiet, limits: { ...AUTO_UPDATE_LIMITS, totalPerDay: NaN } }).ok, false);
  assert.equal(checkLimits(null).ok, false);
});

test("the constants file holds every number and the minimums of the 0.7.0 engine", async () => {
  const constants = await import("../lib/auto-update-constants.mjs");
  assert.deepEqual({ ...constants.MINIMUM_SCAN_VERSIONS }, { ruleset: 1, scanner: "0.7.0", engineRevs: ["65988d84f58a155ba2f8ffb352c4bb1d1cf96107"] });
  assert.equal(Object.isFrozen(constants.MINIMUM_SCAN_VERSIONS.engineRevs), true);
  assert.equal(Object.isFrozen(constants.AUTO_UPDATE_LIMITS), true);
  assert.equal(readFileSync(join(REPO_ROOT, "scripts", "lib", "auto-update-constants.mjs"), "utf8").includes("community-auto-updates.json"), true);
});
