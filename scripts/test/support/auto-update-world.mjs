/**
 * A small world for the tests of the automatic version-only update: a repository with the reviewed source of version 1.0.0 of a plugin, its
 * human registry entry, the uploads, a fake mirror, and a bucket (a directory) with the marketplace's records built from the real 0.7.0 scan record.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createDirectoryStore } from "../../lib/marketplace-publish.mjs";
import { autoUpdateReason } from "../../lib/auto-update.mjs";
import { sha256Hex } from "../../lib/plugin-package.mjs";
import { createTarGz } from "../../lib/tar-archive.mjs";

export const NOW = Date.parse("2026-12-08T12:00:00Z");
export const PLUGIN = "acme-crm";
export const HUMAN_SUBMISSION = "20261203-0123456789ab";
export const AUTO_SUBMISSION = "20261208-0123456789cd";
export const VALID_ICON = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="#FF6600"><path d="M2 2h20v20H2z"/></svg>\n';

/** The reviewed source of version 1.0.0 of a plugin, as `writeReviewSource` commits it (no dotfiles, no node_modules). */
export function approvedFiles(version = "1.0.0") {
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

export function tarballOf(files, extra = []) {
  const entries = [{ path: PLUGIN, type: "directory" }];
  for (const [path, { content, executable }] of files) entries.push({ path: `${PLUGIN}/${path}`, type: "file", content, executable });
  for (const item of extra) entries.push(item);
  return createTarGz(entries, { mtimeSeconds: 1_700_000_000 });
}

export function humanEntry(uploadSha256, overrides = {}) {
  return {
    submission: HUMAN_SUBMISSION, publisher_slug: "acme", tag: "v1.0.0", tarball_sha256: uploadSha256, publisher: "Acme Inc.", display_name: "Acme CRM",
    status: "beta", status_reason: "Official Acme API; reviewed at v1.0.0.", tos_risk: "low", reviewed_by: "a-maintainer", reviewed_at: "2026-11-20", ...overrides,
  };
}

/** A repository root with the reviewed source of 1.0.0, the human upload, and a context to ingest with. */
export function setup() {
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

export function updateFor(registry, uploadBytes, overrides = {}) {
  return {
    plugin: PLUGIN, version: "1.0.1", submission: AUTO_SUBMISSION, upload_sha256: sha256Hex(uploadBytes), base_version: "1.0.0", base_upload_sha256: registry[PLUGIN].tarball_sha256,
    publisher_slug: "acme", scan_sha256: sha256Hex(uploadBytes), valid_until: "2026-12-14T12:00:00Z",
    reason: autoUpdateReason({ plugin: PLUGIN, version: "1.0.1", baseVersion: "1.0.0", uploadSha256: sha256Hex(uploadBytes) }), validUntilMs: Date.parse("2026-12-14T12:00:00Z"), ...overrides,
  };
}

export function fakeMirror(existing = {}) {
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

export const RECORD = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "fixtures", "scan-0.7.0-update-version-only.json"), "utf8"));

/** A bucket (as a directory) with the records of an automatic update: its submission, its scan record, the base's mirror notes, and the publisher's other submissions. */
export function bucketFor({ update, uploadBytes = null, scanChange = () => {}, submissionChange = () => {}, otherSubmissions = [] }) {
  const bucket = mkdtempSync(join(tmpdir(), "auto-update-bucket-"));
  const put = (key, value) => {
    const path = join(bucket, "v1", key);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof value === "string" || Buffer.isBuffer(value) ? value : JSON.stringify(value));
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
  if (uploadBytes) put(`publish/uploads/${update.submission}.tar.gz`, uploadBytes);
  for (const other of otherSubmissions) put(`publish/submissions/${other.id}.json`, other);
  put(`publish/mirrors/community-${PLUGIN}-v1.0.0.md`, `- Original asset sha256: \`${update.base_upload_sha256}\`\n`);
  return { bucket, store: createDirectoryStore(bucket), cleanUp: () => rmSync(bucket, { recursive: true, force: true }) };
}

