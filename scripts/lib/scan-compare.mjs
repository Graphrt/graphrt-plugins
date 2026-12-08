/**
 * The comparison of a submission with the last published version of its plugin, as the marketplace scanner writes it into
 * the scan record. The contract (field names, types, what binds it to a version) is docs/scan-record-compare.md; this file
 * reads it and fails closed: a comparison that is not exactly that shape, is not about the last version that was published,
 * or says anything that does not add up is `invalid`, and an invalid comparison gives no per-file section and no label.
 * Nothing runs here: the engine's `compare` (Graphrt/graphrt#305, crate graphrt-plugin-scan) was computed by the scanner.
 */
import { join } from "node:path";
import { communityReleaseTagFor } from "./community-plugins.mjs";
import { sha256Hex, tarballNameFor } from "./plugin-package.mjs";

const SHA256 = /^[0-9a-f]{64}$/;
const FINDING_CLASSES = ["info", "review", "block"];
export const COMPARISON_SCHEMA = 1;
const PUBLISHED_TARBALLS_PREFIX = "blobs/tarballs/";
const MIRROR_NOTES_PREFIX = "publish/mirrors/";
const NOTE_UPLOAD_SHA256 = /^- Original asset sha256: `([0-9a-f]{64})`$/gm;
const NOTE_MIRRORED_SHA256 = /^- Mirrored \(canonical repack\) sha256: `([0-9a-f]{64})`$/gm;
const MAX_PUBLISHED_BYTES = 64 * 1024 * 1024;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isStringList = (value) => Array.isArray(value) && value.every((item) => typeof item === "string");
const fail = (why) => ({ ok: false, why });

function findingOf(raw) {
  if (!isObject(raw) || typeof raw.code !== "string" || !FINDING_CLASSES.includes(raw.class) || typeof raw.message !== "string") return null;
  if (raw.file !== undefined && raw.file !== null && typeof raw.file !== "string") return null;
  if (raw.line !== undefined && raw.line !== null && !Number.isInteger(raw.line)) return null;
  return { code: raw.code, class: raw.class, message: raw.message, ...(typeof raw.file === "string" ? { file: raw.file } : {}), ...(Number.isInteger(raw.line) ? { line: raw.line } : {}) };
}

/** `[{path, findings}]` with every part well formed, or null. `allowBlock` is false for findings the update brings. */
function perFile(value, { allowBlock }) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const entry of value) {
    if (!isObject(entry) || !(entry.path === null || typeof entry.path === "string") || !Array.isArray(entry.findings)) return null;
    const findings = entry.findings.map(findingOf);
    if (findings.some((finding) => finding === null)) return null;
    if (!allowBlock && findings.some((finding) => finding.class === "block")) return null;
    out.push({ path: entry.path, findings });
  }
  return out;
}

/**
 * The engine's `Comparison` (schema 1) when it is exactly that: every field of the contract is there with its type, no list
 * holds anything but what it should, and the findings the update brings are not `block`.
 *
 * @returns `{ok: true, comparison}` or `{ok: false, why}` (object)
 */
export function checkComparison(raw) {
  if (!isObject(raw)) return fail("it is not an object");
  if (raw.schema !== COMPARISON_SCHEMA) return fail("its schema is not 1");
  if (typeof raw.eligible !== "boolean") return fail("eligible is not a boolean");
  for (const name of ["reasons", "inherited", "version_only", "changed", "new_files", "removed"]) {
    if (!isStringList(raw[name])) return fail(`${name} is not a list of strings`);
  }
  if (!Array.isArray(raw.added) || raw.added.some((item) => !isObject(item) || typeof item.group !== "string" || typeof item.item !== "string")) return fail("added is not a list of {group, item}");
  const findingsNew = perFile(raw.findings_new, { allowBlock: false });
  if (!findingsNew) return fail("findings_new is not well formed or holds a block finding");
  const findingsInherited = perFile(raw.findings_inherited, { allowBlock: true });
  if (!findingsInherited) return fail("findings_inherited is not well formed");
  let version = null;
  if (raw.version !== undefined && raw.version !== null) {
    if (!isObject(raw.version) || ![raw.version.from, raw.version.to].every((part) => part === null || part === undefined || typeof part === "string")) return fail("version is not {from, to}");
    version = { from: raw.version.from ?? null, to: raw.version.to ?? null };
  }
  return {
    ok: true,
    comparison: {
      eligible: raw.eligible, reasons: raw.reasons, inherited: raw.inherited, version_only: raw.version_only, changed: raw.changed, new_files: raw.new_files,
      removed: raw.removed, findings_new: findingsNew, findings_inherited: findingsInherited, added: raw.added.map((item) => ({ group: item.group, item: item.item })), version,
    },
  };
}

/**
 * What the scan record says about the comparison, tied to the version that is published:
 * - `{state: "absent"}`: the record has no `compare` (a scanner that does not write it yet), or there is no published version to compare with;
 * - `{state: "invalid", why}`: it is there and cannot be trusted (shape, schema, not about the published tarball, other versions);
 * - `{state: "ok", comparison}`.
 *
 * @param record - The checked scan record (object)
 * @param published - `publishedBaseline(...)` of the registry entry, or null for a first submission (object|null)
 */
export function readComparison(record, published) {
  const section = record?.compare;
  if (section === undefined || section === null) return { state: "absent" };
  if (!published || published.problem || !SHA256.test(published.publishedSha256 ?? "")) return { state: "invalid", why: "there is no published version it can be tied to" };
  if (!isObject(section)) return { state: "invalid", why: "the compare section is not an object" };
  if (section.approved_sha256 !== published.publishedSha256) return { state: "invalid", why: "it is not about the tarball of the last published version" };
  const checked = checkComparison(section.comparison);
  if (!checked.ok) return { state: "invalid", why: checked.why };
  const { version } = checked.comparison;
  // An update that is eligible raised the version, and the engine then says from which to which.
  if (checked.comparison.eligible && !(version?.from && version?.to)) return { state: "invalid", why: "it says eligible without the version change" };
  if (version?.from && published.version && version.from !== published.version) return { state: "invalid", why: "it compares with another version than the last published one" };
  if (version?.to && typeof record.report?.version === "string" && version.to !== record.report.version) return { state: "invalid", why: "it is about another version than this submission's" };
  return { state: "ok", comparison: checked.comparison };
}

/**
 * The last version of a plugin that was published, proved from the registry and the marketplace mirror rather than taken from
 * the scan record. The registry entry of a marketplace plugin holds the sha256 of the reviewed *upload* (`tarball_sha256`), and
 * what is published is the canonical *repack* of it, mirrored at `blobs/tarballs/<name>-<version>.tar.gz`; the mirror notes
 * (`publish/mirrors/<release tag>.md`) record both. The version counts as published only when the mirrored tarball exists, its
 * sha256 is the one the notes record, the notes name the registry's upload sha256, and the version is not yanked.
 *
 * @returns null (no entry: a first submission), `{version, uploadSha256, publishedSha256}`, or `{version, problem}` (object|null)
 */
export function publishedBaseline(store, pluginName, registryEntry, state, workDirectory) {
  if (!isObject(registryEntry)) return null;
  const version = typeof registryEntry.tag === "string" && /^v[0-9A-Za-z.+-]{1,64}$/.test(registryEntry.tag) ? registryEntry.tag.slice(1) : null;
  const uploadSha256 = typeof registryEntry.tarball_sha256 === "string" && SHA256.test(registryEntry.tarball_sha256) ? registryEntry.tarball_sha256 : null;
  if (!version || !uploadSha256) return { version, problem: "the registry entry of the last version has no usable tag or archive sha256" };
  if (state?.plugins?.[pluginName]?.yanked?.[version] !== undefined) return { version, problem: "the last version in the registry is yanked" };
  const download = (key) => store.get(key, join(workDirectory, key.replace(/[^A-Za-z0-9]+/g, "_")));
  let tarball;
  let notes;
  try {
    tarball = download(`${PUBLISHED_TARBALLS_PREFIX}${tarballNameFor(pluginName, version)}`);
    notes = download(`${MIRROR_NOTES_PREFIX}${communityReleaseTagFor(pluginName, version)}.md`);
  } catch {
    return { version, problem: "the published tarball of the last version could not be read" };
  }
  if (!tarball || !notes) return { version, problem: "the last version in the registry is not published yet (no mirrored tarball)" };
  if (tarball.bytes.length > MAX_PUBLISHED_BYTES) return { version, problem: "the published tarball is larger than this workflow reads" };
  const text = notes.bytes.toString("utf8");
  const publishedSha256 = sha256Hex(tarball.bytes);
  // Each line has to be there exactly once: with none the notes prove nothing, with two the first is no better than the second.
  const uploads = [...text.matchAll(NOTE_UPLOAD_SHA256)].map((match) => match[1]);
  const repacks = [...text.matchAll(NOTE_MIRRORED_SHA256)].map((match) => match[1]);
  if (uploads.length !== 1 || uploads[0] !== uploadSha256) return { version, problem: "the mirror notes do not name the registry's archive sha256 exactly once" };
  if (repacks.length !== 1 || repacks[0] !== publishedSha256) return { version, problem: "the mirrored tarball is not the one the mirror notes record exactly once" };
  return { version, uploadSha256, publishedSha256 };
}

/**
 * What does not add up between the scan record and what the queue knows (the registry, the submission): sentences for the
 * `incomplete` banner, which also withholds the label. Fixed text only.
 */
export function consistencyProblems(record, submission, published) {
  const problems = [];
  const report = record.report;
  if (typeof report.plugin === "string" && report.plugin !== submission.name) problems.push("the report is about another plugin than the submission");
  if (typeof report.version === "string" && report.version !== submission.version) problems.push("the report is about another version than the submission");
  const baseline = isObject(record.baseline) ? record.baseline : null;
  if (baseline?.state === "compared" && published?.version && baseline.version !== published.version) problems.push("the scan compared with another version than the last published one");
  if (baseline?.state === "compared" && !published) problems.push("the scan compared with a version the registry does not have");
  return problems;
}
