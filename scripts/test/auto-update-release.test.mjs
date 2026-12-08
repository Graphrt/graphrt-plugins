import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { AUTO_UPDATE_LIMITS } from "../lib/auto-update-constants.mjs";
import { buildDerivedTarballs } from "../lib/auto-update-build.mjs";
import { prepareAutoUpdates } from "../lib/auto-update-release.mjs";
import { approvedSourceDirectory, derivedYankReason, derivedYanks, readAutoUpdatesFile, selectAutoUpdates } from "../lib/auto-update-registry.mjs";
import { autoUpdateReason, rewriteVersions, readApprovedSource } from "../lib/auto-update.mjs";
import { ingestCommunityPlugins, parseMirrorSourceSha256 } from "../lib/community-ingest.mjs";
import { applyMarketplaceState, readMarketplaceState } from "../lib/marketplace-state.mjs";
import { createDirectoryStore } from "../lib/marketplace-publish.mjs";
import { sha256Hex } from "../lib/plugin-package.mjs";
import { createTarGz, readTarGz } from "../lib/tar-archive.mjs";

const NOW = Date.parse("2026-12-08T12:00:00Z");
const PLUGIN = "acme-crm";
const HUMAN_SUBMISSION = "20261203-0123456789ab";
const AUTO_SUBMISSION = "20261208-0123456789cd";
const VALID_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#FF6600"><path d="M2 2h20v20H2z"/></svg>\n';

/** The reviewed source of version 1.0.0 of a plugin, as `writeReviewSource` commits it (no dotfiles, no node_modules). */
function approvedFiles(version = "1.0.0") {
  const manifest = {
    name: PLUGIN, version, description: "Acme CRM contacts and deals", runtime: "process", command: "node", args: ["plugin.mjs"],
    permissions: { network: true, secrets: true, env: ["ACME_API_KEY"] },
    nodes: [{ kind: "acme-crm.list_contacts", title: "List contacts", description: "Lists contacts", config_schema: { type: "object", properties: { limit: { type: "integer" } } }, outputs: [{ name: "contacts", type: "object" }] }],
    tools: [{ name: "list_contacts", description: "Lists CRM contacts", parameters: { type: "object" } }],
  };
  const file = (text) => ({ content: Buffer.from(text), executable: false });
  return new Map([
    ["graphrt-plugin.json", file(`${JSON.stringify(manifest, null, 2)}\n`)],
    ["plugin.mjs", file("process.stdin.resume();\n")],
    ["README.md", file("# Acme CRM\n\n> **Warning:** Writes go to your live CRM.\n")],
    ["icon.svg", file(VALID_ICON)],
    ["package.json", file(`${JSON.stringify({ name: PLUGIN, version, private: true }, null, 2)}\n`)],
  ]);
}

function tarballOf(files, extra = []) {
  const entries = [{ path: PLUGIN, type: "directory" }];
  for (const [path, { content, executable }] of files) entries.push({ path: `${PLUGIN}/${path}`, type: "file", content, executable });
  for (const item of extra) entries.push(item);
  return createTarGz(entries, { mtimeSeconds: 1_700_000_000 });
}

function humanEntry(uploadSha256, overrides = {}) {
  return {
    submission: HUMAN_SUBMISSION, publisher_slug: "acme", tag: "v1.0.0", tarball_sha256: uploadSha256, publisher: "Acme Inc.", display_name: "Acme CRM",
    status: "beta", status_reason: "Official Acme API; reviewed at v1.0.0.", tos_risk: "low", reviewed_by: "a-maintainer", reviewed_at: "2026-11-20", ...overrides,
  };
}

/** A repository root with the reviewed source of 1.0.0, the human upload, and a context to ingest with. */
function setup() {
  const root = mkdtempSync(join(tmpdir(), "auto-update-release-"));
  const files = approvedFiles();
  for (const [path, { content }] of files) {
    mkdirSync(dirname(join(root, "submissions", PLUGIN, "1.0.0", path)), { recursive: true });
    writeFileSync(join(root, "submissions", PLUGIN, "1.0.0", path), content);
  }
  // The reviewed source is committed in the repository, as the review pull request commits it: the packer packs the files git tracks.
  const git = (...argumentList) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@t.invalid", "-c", "commit.gpgsign=false", ...argumentList], { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("add", "-A");
  git("commit", "-q", "-m", "reviewed source");
  const humanUpload = tarballOf(files);
  const registry = { [PLUGIN]: humanEntry(sha256Hex(humanUpload)) };
  return { root, files, humanUpload, registry, cleanUp: () => rmSync(root, { recursive: true, force: true }) };
}

function updateFor(registry, uploadBytes, overrides = {}) {
  return {
    plugin: PLUGIN, version: "1.0.1", submission: AUTO_SUBMISSION, upload_sha256: sha256Hex(uploadBytes), base_version: "1.0.0", base_upload_sha256: registry[PLUGIN].tarball_sha256,
    publisher_slug: "acme", scan_sha256: sha256Hex(uploadBytes), valid_until: "2026-12-14T12:00:00Z",
    reason: autoUpdateReason({ plugin: PLUGIN, version: "1.0.1", baseVersion: "1.0.0", uploadSha256: sha256Hex(uploadBytes) }), validUntilMs: Date.parse("2026-12-14T12:00:00Z"), ...overrides,
  };
}

function fakeMirror(existing = {}) {
  const releases = new Map(Object.entries(existing));
  const created = [];
  return {
    created,
    readMirroredTarball: (tag) => releases.get(tag)?.bytes ?? null,
    readMirrorNotes: (tag) => releases.get(tag)?.notes ?? null,
    createMirrorRelease: (release) => {
      created.push({ ...release, bytes: readFileSync(release.tarballPath) });
      releases.set(release.releaseTag, { bytes: readFileSync(release.tarballPath), notes: release.notes });
    },
  };
}

async function ingest({ root, registry, uploads, update, mirror = fakeMirror() }) {
  const work = mkdtempSync(join(tmpdir(), "auto-update-work-"));
  const logs = [];
  try {
    const derived = update ? new Map([[PLUGIN, { entry: { ...registry[PLUGIN], submission: update.submission, tag: `v${update.version}`, tarball_sha256: update.upload_sha256 }, update, released: false }]]) : new Map();
    const result = await ingestCommunityPlugins(registry, {
      derived, officialNames: [], workDirectory: work, repositoryRoot: root, blobMirror: mirror, log: (line) => logs.push(line),
      downloadTarball: async () => assert.fail("a submission is never downloaded from GitHub"),
      downloadSubmission: async (id) => uploads[id],
    });
    return { ...result, logs, mirror };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---- which entries take effect ----------------------------------------------------------------------------------------------------------------

test("an entry takes effect only with the switch on, before it expires, on the current base, not yanked; a released one stays whatever the switch says", () => {
  const { registry, files, cleanUp } = setup();
  try {
    const upload = tarballOf(rewriteVersions(files, { from: "1.0.0", to: "1.0.1" }));
    const update = updateFor(registry, upload);
    const select = (change = {}) => selectAutoUpdates({ registry, entries: [update], state: { plugins: {} }, now: NOW, switchOn: true, isReleased: () => false, ...change });
    assert.equal(select().derived.get(PLUGIN).entry.tag, "v1.0.1");
    assert.equal(select().derived.get(PLUGIN).entry.tarball_sha256, update.upload_sha256);
    assert.equal(select().derived.get(PLUGIN).entry.display_name, "Acme CRM", "the listing is the human entry's");
    assert.equal(select({ switchOn: false }).derived.size, 0, "off by default");
    assert.equal(select({ now: NOW + 8 * 24 * 3600 * 1000 }).derived.size, 0, "expired");
    assert.equal(select({ isReleased: () => true, switchOn: false, now: NOW + 30 * 24 * 3600 * 1000 }).derived.get(PLUGIN).released, true, "a version that was already released stays");
    assert.equal(select({ state: { plugins: { [PLUGIN]: { yanked: { "1.0.0": "broken" } } } } }).derived.size, 0, "the base is yanked");
    assert.equal(select({ registry: { [PLUGIN]: { ...registry[PLUGIN], tag: "v1.1.0" } } }).derived.size, 0, "the registry moved on");
    assert.equal(select({ registry: { [PLUGIN]: { ...registry[PLUGIN], tarball_sha256: "f".repeat(64) } } }).derived.size, 0, "another upload is pinned");
    assert.equal(select({ registry: { [PLUGIN]: { ...registry[PLUGIN], publisher_slug: "other" } } }).derived.size, 0);
    assert.equal(select({ registry: { other: registry[PLUGIN] } }).derived.size, 0, "the plugin is not in the registry");
    assert.equal(select({ entries: [updateFor(registry, upload, { version: "9.0.0" })] }).derived.size, 0, "a jump of a major version");
    const higher = updateFor(registry, upload, { version: "1.0.2", submission: "20261208-0123456789ee" });
    assert.equal(select({ entries: [update, higher] }).derived.get(PLUGIN).entry.tag, "v1.0.2", "the highest version of the plugin");
    assert.equal(select({ isReleased: () => { throw new Error("boom"); } }).derived.get(PLUGIN).released, false, "a failing lookup is not a release");
    assert.deepEqual(selectAutoUpdates({ registry, entries: [], state: {}, now: NOW, switchOn: true, isReleased: () => false }), { derived: new Map(), skipped: [] });
  } finally {
    cleanUp();
  }
});

test("a version derived from a base that is yanked as malware is yanked too", () => {
  const entry = { plugin: PLUGIN, version: "1.0.1", base_version: "1.0.0" };
  const state = { plugins: { [PLUGIN]: { yanked: { "1.0.0": "security:malware: osv MAL-1 in x@1" } } } };
  assert.deepEqual(derivedYanks({ entries: [entry], state }), { [PLUGIN]: { "1.0.1": derivedYankReason("1.0.0", "security:malware: osv MAL-1 in x@1") } });
  assert.match(derivedYankReason("1.0.0", "security:malware: osv MAL-1 in x@1"), /^security:malware: /);
  assert.deepEqual(derivedYanks({ entries: [entry], state: { plugins: { [PLUGIN]: { yanked: { "1.0.0": "broken" } } } } }), { [PLUGIN]: { "1.0.1": "derived from 1.0.0, which is yanked" } }, "a yank of the base pulls every version derived from it");
  assert.deepEqual(derivedYanks({ entries: [entry], state: { plugins: { [PLUGIN]: { yanked: { "1.0.1": "broken" } } } } }), {}, "a yank of a derived version pulls only that version");
  assert.deepEqual(derivedYanks({ entries: [entry], state: { plugins: {} } }), {});
  assert.deepEqual(derivedYanks({ entries: null, state: null }), {});
});

// ---- the reader never makes the signing job throw ---------------------------------------------------------------------------------------------

test("fuzz: whatever the file holds, reading it, the state it feeds and applying the state to a head never throw", () => {
  const scratch = mkdtempSync(join(tmpdir(), "auto-update-fuzz-"));
  let seed = 31337;
  const random = (max) => { seed = (seed + 0x6d2b79f5) >>> 0; let value = Math.imul(seed ^ (seed >>> 15), seed | 1); value ^= value + Math.imul(value ^ (value >>> 7), value | 61); return ((value ^ (value >>> 14)) >>> 0) % max; };
  const words = [PLUGIN, "other", "__proto__", "constructor", "toString", "1.0.0", "1.0.1", "1.0.2", "x", "", "a".repeat(300), "2026-12-14T12:00:00Z"];
  const anyValue = (depth) => {
    const kind = random(depth > 2 ? 4 : 7);
    if (kind === 0) return null;
    if (kind === 1) return random(100) - 50;
    if (kind === 2) return words[random(words.length)];
    if (kind === 3) return random(2) === 0;
    if (kind === 4) return Array.from({ length: random(3) }, () => anyValue(depth + 1));
    return Object.fromEntries(Array.from({ length: random(6) }, () => [words[random(words.length)], anyValue(depth + 1)]));
  };
  const goodEntry = (version, base = "1.0.0") => ({ submission: "20261208-0123456789cd", upload_sha256: "a".repeat(64), base_version: base, base_upload_sha256: "b".repeat(64), publisher_slug: "acme", scan_sha256: "c".repeat(64), valid_until: "2026-12-14T12:00:00Z", reason: autoUpdateReason({ plugin: PLUGIN, version, baseVersion: base, uploadSha256: "a".repeat(64) }) });
  const head = { schema: "graphrt.head/1", plugins: { [PLUGIN]: { statements: { "1.0.0": "x", "1.0.1": "y" }, stable: "1.0.1", beta: null, yanked: {}, deprecated: null } }, skills: {} };
  try {
    for (let count = 0; count < 1500; count += 1) {
      const fileValue = random(3) === 0 ? { schema: 1, updates: { [PLUGIN]: { "1.0.1": random(2) === 0 ? goodEntry("1.0.1") : anyValue(0), [words[random(words.length)]]: anyValue(0) }, [words[random(words.length)]]: anyValue(0) } } : anyValue(0);
      const updatesPath = join(scratch, "updates.json");
      const statePath = join(scratch, "state.json");
      const yanksPath = join(scratch, "yanks.json");
      writeFileSync(updatesPath, random(10) === 0 ? "{ not json" : JSON.stringify(fileValue));
      const baseYank = random(2) === 0 ? { "1.0.0": "security:malware: osv MAL-1 in x@1" } : {};
      writeFileSync(statePath, JSON.stringify({ plugins: { [PLUGIN]: { yanked: baseYank } }, skills: {} }));
      writeFileSync(yanksPath, JSON.stringify({ schema: 1, plugins: {} }));
      const registry = { [PLUGIN]: humanEntry("b".repeat(64)) };
      assert.doesNotThrow(() => {
        const { entries } = readAutoUpdatesFile(updatesPath, { knownPlugins: new Set([PLUGIN]), officialNames: new Set(["beta"]) });
        selectAutoUpdates({ registry, entries, state: { plugins: { [PLUGIN]: { yanked: baseYank } } }, now: NOW, switchOn: random(2) === 0, isReleased: () => random(2) === 0 });
        const state = readMarketplaceState(statePath, yanksPath, new Set(["beta"]), updatesPath);
        applyMarketplaceState(head, state);
      }, `case ${count}`);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("a missing, empty or unreadable file adds nothing and leaves the state the same object", () => {
  const scratch = mkdtempSync(join(tmpdir(), "auto-update-empty-"));
  try {
    writeFileSync(join(scratch, "state.json"), JSON.stringify({ plugins: { [PLUGIN]: { yanked: { "1.0.0": "broken" } } }, skills: {} }));
    writeFileSync(join(scratch, "yanks.json"), JSON.stringify({ schema: 1, plugins: {} }));
    const without = readMarketplaceState(join(scratch, "state.json"), join(scratch, "yanks.json"), new Set(), null);
    for (const content of [undefined, '{"schema":1,"updates":{}}', "{ nope", "[]", ""]) {
      const path = join(scratch, "updates.json");
      if (content === undefined) rmSync(path, { force: true }); else writeFileSync(path, content);
      assert.deepEqual(readMarketplaceState(join(scratch, "state.json"), join(scratch, "yanks.json"), new Set(), path), without, String(content));
    }
    assert.deepEqual(readAutoUpdatesFile(join(scratch, "nothing.json")), { entries: [], ignored: [], problems: [] });
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

// ---- what ships: the approved source, never the upload ----------------------------------------------------------------------------------------

test("an automatic version ships the approved source with the version rewritten; nothing of the upload, node_modules included, is in the tarball", async () => {
  const { root, files, humanUpload, registry, cleanUp } = setup();
  try {
    const derivedFiles = rewriteVersions(files, { from: "1.0.0", to: "1.0.1" });
    const evil = "EVIL-PAYLOAD-MARKER-d41d8cd98f00b204e9800998ecf8427e";
    const upload = tarballOf(derivedFiles, [
      { path: `${PLUGIN}/node_modules/evil/index.js`, type: "file", content: Buffer.from(`module.exports = "${evil}";\n`) },
      { path: `${PLUGIN}/node_modules/.bin/run`, type: "file", content: Buffer.from(evil) },
    ]);
    const update = updateFor(registry, upload);
    const { released, skipped, logs, mirror } = await ingest({ root, registry, uploads: { [HUMAN_SUBMISSION]: humanUpload, [AUTO_SUBMISSION]: upload }, update });
    assert.deepEqual(skipped, [], logs.join("\n"));
    assert.equal(released.length, 1);
    const [item] = released;
    assert.equal(item.catalogEntry.version, "1.0.1");
    assert.equal(item.catalogEntry.approval, "auto");
    assert.equal(item.catalogEntry.base_version, "1.0.0");
    assert.equal(item.catalogEntry.publisher_slug, "acme");
    assert.match(item.catalogEntry.repository_url ?? "", /submissions\/acme-crm\/1\.0\.0$/, "the source link is the approved version's directory");
    assert.match(item.catalogEntry.readme_url, /submissions\/acme-crm\/1\.0\.0\/README\.md$/);
    const [mirrored] = mirror.created;
    assert.ok(!mirrored.bytes.includes(Buffer.from(evil)), "not one byte of the upload's node_modules is in the tarball");
    const shipped = readTarGz(mirrored.bytes);
    assert.ok(!shipped.some((entry) => entry.path.includes("evil")), "no path of it either");
    assert.equal(JSON.parse(shipped.find((entry) => entry.path === `${PLUGIN}/graphrt-plugin.json`).content.toString()).version, "1.0.1");
    assert.equal(JSON.parse(shipped.find((entry) => entry.path === `${PLUGIN}/package.json`).content.toString()).version, "1.0.1");
    assert.match(mirrored.notes, /Published automatically from the reviewed version 1\.0\.0 \(approval: auto\)/);
    assert.doesNotMatch(mirrored.notes, /Reviewed by @/, "nobody reviewed this version");
    assert.equal(parseMirrorSourceSha256(mirrored.notes), update.upload_sha256);
    // The shipped files are the approved ones: every file but the version fields is the approved file.
    const shippedPlugin = shipped.find((entry) => entry.path === `${PLUGIN}/plugin.mjs`).content.toString();
    assert.equal(shippedPlugin, files.get("plugin.mjs").content.toString());
    // A second run reuses the mirror and does not need the upload.
    const again = await ingest({ root, registry, uploads: {}, update, mirror });
    assert.equal(again.released[0].mirrorAction, "mirrored");
  } finally {
    cleanUp();
  }
});

test("an upload that holds anything the approved source does not is refused, and the approved version stays in the catalog", async () => {
  const { root, files, humanUpload, registry, cleanUp } = setup();
  try {
    const derivedFiles = rewriteVersions(files, { from: "1.0.0", to: "1.0.1" });
    const bad = {
      "a dotfile": [{ path: `${PLUGIN}/.env`, type: "file", content: Buffer.from("TOKEN=x") }],
      "a file that code can import": [{ path: `${PLUGIN}/.hidden.mjs`, type: "file", content: Buffer.from("export default 1;\n") }],
      "an extra file": [{ path: `${PLUGIN}/extra.mjs`, type: "file", content: Buffer.from("export default 1;\n") }],
      "an empty directory": [{ path: `${PLUGIN}/data`, type: "directory" }],
    };
    for (const [name, extra] of Object.entries(bad)) {
      const upload = tarballOf(derivedFiles, extra);
      const update = updateFor(registry, upload);
      const result = await ingest({ root, registry, uploads: { [HUMAN_SUBMISSION]: humanUpload, [AUTO_SUBMISSION]: upload }, update });
      assert.equal(result.released.length, 1, name);
      assert.equal(result.released[0].catalogEntry.version, "1.0.0", `${name}: the approved version stays`);
      assert.equal(result.released[0].catalogEntry.approval, undefined, name);
      assert.match(result.skipped[0].reason, /automatic version 1\.0\.1 skipped: the upload is not the approved source/, name);
    }
    // An upload of other code with the same sha256 is impossible; an upload of another sha256 than the entry's is refused too.
    const upload = tarballOf(derivedFiles);
    const lying = updateFor(registry, upload, { upload_sha256: "9".repeat(64) });
    const result = await ingest({ root, registry, uploads: { [HUMAN_SUBMISSION]: humanUpload, [AUTO_SUBMISSION]: upload }, update: lying });
    assert.equal(result.released[0].catalogEntry.version, "1.0.0");
    assert.match(result.skipped[0].reason, /does not match the reviewed/);
  } finally {
    cleanUp();
  }
});

test("with no entries the ingest is the one that exists without this path: the same calls, the same items", async () => {
  const { root, humanUpload, registry, cleanUp } = setup();
  try {
    const run = async (derived) => {
      const work = mkdtempSync(join(tmpdir(), "auto-update-identity-"));
      const mirror = fakeMirror();
      try {
        const result = await ingestCommunityPlugins(registry, {
          ...(derived === undefined ? {} : { derived }), officialNames: [], workDirectory: work, repositoryRoot: root, blobMirror: mirror, log: () => {},
          downloadSubmission: async () => humanUpload, downloadTarball: async () => assert.fail("no download"),
        });
        return { items: JSON.stringify(result), mirrored: mirror.created.map((release) => ({ tag: release.releaseTag, notes: release.notes, bytes: release.bytes.toString("base64") })) };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
    const without = await run(undefined);
    assert.equal(JSON.parse(without.items).released.length, 1);
    assert.deepEqual(await run(new Map()), without);
  } finally {
    cleanUp();
  }
});

// ---- the tarball is built in the job without credentials, and only received by the one that signs --------------------------------------------

test("the build job derives the tarball; the signing job takes it as it is, builds nothing, and refuses a version the build made no tarball for", async () => {
  const { root, files, humanUpload, registry, cleanUp } = setup();
  const out = mkdtempSync(join(tmpdir(), "auto-update-build-"));
  try {
    const upload = tarballOf(rewriteVersions(files, { from: "1.0.0", to: "1.0.1" }));
    const update = updateFor(registry, upload);
    writeFileSync(join(root, "community-auto-updates.json"), JSON.stringify({ schema: 1, updates: { [PLUGIN]: { "1.0.1": Object.fromEntries(["submission", "upload_sha256", "base_version", "base_upload_sha256", "publisher_slug", "scan_sha256", "valid_until", "reason"].map((key) => [key, update[key]])) } } }));
    const build = (switchOn) => buildDerivedTarballs({ root, registry, state: { plugins: {} }, now: NOW, switchOn, officialNames: new Set(), outputDirectory: out, workDirectory: join(out, "work"), log: () => {} });
    assert.deepEqual(await build(false), [], "the switch is off: nothing is built");
    const [built] = await build(true);
    assert.equal(built.plugin, PLUGIN);
    assert.equal(built.version, "1.0.1");
    const bytes = readFileSync(built.tarballPath);
    assert.equal(sha256Hex(bytes), built.sha256);
    // The signing job: the prebuilt tarball ships, and the packer is never called (a rebuild that would throw proves it).
    const run = async (derivedTarballs) => {
      const work = mkdtempSync(join(tmpdir(), "auto-update-sign-"));
      try {
        const mirror = fakeMirror();
        const result = await ingestCommunityPlugins(registry, {
          derived: new Map([[PLUGIN, { entry: { ...registry[PLUGIN], submission: update.submission, tag: "v1.0.1", tarball_sha256: update.upload_sha256 }, update, released: false }]]),
          derivedTarballs, requirePrebuiltDerived: true, rebuildDerived: () => { throw new Error("the signing job must not build"); },
          officialNames: [], workDirectory: work, repositoryRoot: root, blobMirror: mirror, log: () => {}, downloadTarball: async () => assert.fail("no download"),
          downloadSubmission: async (id) => (id === AUTO_SUBMISSION ? upload : humanUpload),
        });
        return { ...result, mirror };
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    };
    const withTarball = await run(new Map([[`${PLUGIN}@1.0.1`, { bytes, sha256: built.sha256 }]]));
    assert.equal(withTarball.released[0].catalogEntry.version, "1.0.1");
    assert.equal(withTarball.released[0].catalogEntry.approval, "auto");
    assert.deepEqual(withTarball.mirror.created[0].bytes, bytes, "the mirror holds exactly the tarball the build job made");
    const without = await run(new Map());
    assert.equal(without.released[0].catalogEntry.version, "1.0.0", "no tarball from the build: the approved version stays");
    assert.match(without.skipped[0].reason, /the build job made no tarball/);
  } finally {
    rmSync(out, { recursive: true, force: true });
    cleanUp();
  }
});

// ---- the release verifies again with the marketplace's records --------------------------------------------------------------------------------

const RECORD = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "scan-0.7.0-update-version-only.json"), "utf8"));

/** A bucket (as a directory) with the records of an automatic update: its submission, its scan record, the base's mirror notes, and the publisher's other submissions. */
function bucketFor({ update, scanChange = () => {}, submissionChange = () => {}, otherSubmissions = [] }) {
  const bucket = mkdtempSync(join(tmpdir(), "auto-update-bucket-"));
  const put = (key, value) => {
    const path = join(bucket, "v1", key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" ? value : JSON.stringify(value));
  };
  const record = structuredClone(RECORD);
  record.sha256 = update.upload_sha256;
  record.report.sha256 = update.upload_sha256;
  record.report.plugin = PLUGIN;
  record.report.version = "1.0.1";
  record.baseline = { state: "compared", name: PLUGIN, version: "1.0.0", approved_sha256: update.base_upload_sha256, source: "approved_scan" };
  record.compare.approved_sha256 = update.base_upload_sha256;
  record.scanned_at = new Date(NOW - 3600_000).toISOString().replace(/\.\d+Z$/, "Z");
  record.feeds = [{ name: "clamav", version: "63", fetched_at: new Date(NOW - 7200_000).toISOString().replace(/\.\d+Z$/, "Z"), age_seconds: 7200, stale: false }];
  scanChange(record);
  const scanKey = `publish/scans/${update.upload_sha256}.json`;
  put(scanKey, record);
  const submission = { id: update.submission, name: PLUGIN, version: "1.0.1", publisher: "acme", sha256: update.upload_sha256, status: "pending", upload_key: `publish/uploads/${update.submission}.tar.gz`, scan: { record_key: scanKey }, updated_at: new Date(NOW - 3600_000).toISOString() };
  submissionChange(submission);
  put(`publish/submissions/${update.submission}.json`, submission);
  for (const other of otherSubmissions) put(`publish/submissions/${other.id}.json`, other);
  put(`publish/mirrors/community-${PLUGIN}-v1.0.0.md`, `- Original asset sha256: \`${update.base_upload_sha256}\`\n`);
  return { bucket, store: createDirectoryStore(bucket), cleanUp: () => rmSync(bucket, { recursive: true, force: true }) };
}

test("the release verifies a new entry again with the submission, the scan record and the publisher's history, and skips what does not hold", () => {
  const { root, files, registry, cleanUp } = setup();
  const work = mkdtempSync(join(tmpdir(), "auto-update-prepare-"));
  try {
    const upload = tarballOf(rewriteVersions(files, { from: "1.0.0", to: "1.0.1" }));
    const update = updateFor(registry, upload);
    writeFileSync(join(root, "community-auto-updates.json"), JSON.stringify({ schema: 1, updates: { [PLUGIN]: { "1.0.1": Object.fromEntries(["submission", "upload_sha256", "base_version", "base_upload_sha256", "publisher_slug", "scan_sha256", "valid_until", "reason"].map((key) => [key, update[key]])) } } }));
    // The record is the real 0.7.0 one (its engine revision is the one on the list of the constants), so a clean entry is verified and used.
    const prepare = (store, change = {}) => prepareAutoUpdates({ root, registry, state: { plugins: {} }, now: NOW, switchOn: true, store, mirror: null, officialNames: new Set(), workDirectory: work, log: () => {}, ...change });
    const { store, cleanUp: cleanBucket } = bucketFor({ update });
    try {
      const result = prepare(store);
      assert.equal(result.derived.size, 1, JSON.stringify(result.skipped));
      assert.equal(result.derived.get(PLUGIN).entry.tag, "v1.0.1");
      assert.equal(prepare(null).derived.size, 0, "without access to the marketplace nothing can be verified");
      assert.equal(prepare(store, { switchOn: false }).derived.size, 0);
    } finally {
      cleanBucket();
    }
    // The other conditions fail the same way, one at a time, whatever the minimums say.
    for (const [name, options] of Object.entries({
      "a submission of another version": { submissionChange: (value) => { value.version = "1.0.9"; } },
      "an upload that is not the entry's": { submissionChange: (value) => { value.sha256 = "e".repeat(64); } },
      "a scan with a block finding": { scanChange: (value) => { value.report.verdict = "reject"; } },
      "a scan without engine": { scanChange: (value) => { delete value.engine; } },
      "an engine revision that is not on the list": { scanChange: (value) => { value.engine.rev = "a".repeat(40); } },
      "a recent rejection of the publisher": { otherSubmissions: [{ id: "20261201-0123456789ff", publisher: "acme", status: "rejected", updated_at: new Date(NOW - 86400_000).toISOString() }] },
    })) {
      const bucket = bucketFor({ update, ...options });
      try {
        const result = prepare(bucket.store);
        assert.equal(result.derived.size, 0, name);
        assert.ok(result.skipped.length > 0, name);
      } finally {
        bucket.cleanUp();
      }
    }
    assert.equal(AUTO_UPDATE_LIMITS.recordMaxAgeToReleaseMs > AUTO_UPDATE_LIMITS.recordMaxAgeToOpenMs, true);
  } finally {
    rmSync(work, { recursive: true, force: true });
    cleanUp();
  }
});

test("with no file, an empty one or an unreadable one, the preparation uses nothing and logs nothing", () => {
  const { root, registry, cleanUp } = setup();
  try {
    const lines = [];
    const prepare = () => prepareAutoUpdates({ root, registry, state: { plugins: {} }, now: NOW, switchOn: true, store: null, mirror: null, officialNames: new Set(), workDirectory: root, log: (line) => lines.push(line) });
    assert.deepEqual(prepare(), { derived: new Map(), skipped: [] });
    writeFileSync(join(root, "community-auto-updates.json"), '{"schema":1,"updates":{}}\n');
    assert.deepEqual(prepare(), { derived: new Map(), skipped: [] });
    assert.deepEqual(lines, []);
    writeFileSync(join(root, "community-auto-updates.json"), "{ nope");
    assert.deepEqual(prepare().derived.size, 0);
    assert.equal(lines.length, 1);
    assert.equal(approvedSourceDirectory(root, PLUGIN, "1.0.0"), join(root, "submissions", PLUGIN, "1.0.0"));
    assert.ok(readApprovedSource(approvedSourceDirectory(root, PLUGIN, "1.0.0")).size > 0);
  } finally {
    cleanUp();
  }
});
