/**
 * The comparison of a submission with the last published version of its plugin, as the marketplace scanner wrote it into
 * the scan record: the engine's `compare(approved, approved_sha256, new)` (Graphrt/graphrt#305, crate graphrt-plugin-scan)
 * computed at scan time. This repo only reads it; nothing runs here.
 *
 * Where it is in the record is not fixed yet (the scanner starts writing it once the engine with `compare` is pinned), so
 * this reads `record.compare` as either `{approved_sha256, comparison: {...}}` or the comparison itself next to
 * `approved_sha256`, and tolerates every field that is not there. What it never tolerates is a comparison that is not about
 * the version the registry says is the last published one (`approved_sha256` has to be the registry entry's
 * `tarball_sha256`), or one whose `eligible` is not a boolean: those are no comparison, and no comparison gives no label.
 *
 * Fields of the engine's `Comparison`: `schema`, `eligible`, `reasons`, `inherited`, `version_only`, `changed`, `new_files`,
 * `removed`, `findings_new` and `findings_inherited` (`[{path, findings}]`), `added` (`[{group, item}]`), `version`.
 */
const SHA256 = /^[0-9a-f]{64}$/;
const FINDING_CLASSES = ["info", "review", "block"];
const SUPPORTED_SCHEMA = 1;

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const strings = (value) => (Array.isArray(value) ? value.filter((item) => typeof item === "string") : []);

function findingOf(raw) {
  if (!isObject(raw) || typeof raw.code !== "string" || !FINDING_CLASSES.includes(raw.class) || typeof raw.message !== "string") return null;
  return { code: raw.code, class: raw.class, message: raw.message, ...(typeof raw.file === "string" ? { file: raw.file } : {}), ...(Number.isInteger(raw.line) ? { line: raw.line } : {}) };
}

function perFile(value) {
  if (!Array.isArray(value)) return [];
  return value.filter(isObject).map((entry) => ({
    path: typeof entry.path === "string" ? entry.path : null,
    findings: (Array.isArray(entry.findings) ? entry.findings : []).map(findingOf).filter(Boolean),
  }));
}

/** The engine's comparison in a shape the report can trust, or null. */
export function normalizeComparison(raw) {
  if (!isObject(raw) || typeof raw.eligible !== "boolean") return null;
  if (raw.schema !== undefined && raw.schema !== SUPPORTED_SCHEMA) return null;
  for (const name of ["reasons", "inherited", "version_only", "changed", "new_files", "removed", "added", "findings_new", "findings_inherited"]) {
    if (raw[name] !== undefined && raw[name] !== null && !Array.isArray(raw[name])) return null;
  }
  return {
    eligible: raw.eligible,
    reasons: strings(raw.reasons),
    inherited: strings(raw.inherited),
    version_only: strings(raw.version_only),
    changed: strings(raw.changed),
    new_files: strings(raw.new_files),
    removed: strings(raw.removed),
    findings_new: perFile(raw.findings_new),
    findings_inherited: perFile(raw.findings_inherited),
    added: (Array.isArray(raw.added) ? raw.added : []).filter((item) => isObject(item) && typeof item.group === "string" && typeof item.item === "string"),
  };
}

/**
 * The comparison in a scan record, when it is about `approvedSha256` (the `tarball_sha256` of the registry entry of the last
 * published version).
 *
 * @returns The normalised comparison or null (object|null)
 */
export function readComparison(record, approvedSha256) {
  if (!SHA256.test(approvedSha256 ?? "")) return null;
  const section = record?.compare;
  if (!isObject(section)) return null;
  const about = section.approved_sha256 ?? section.baseline_sha256;
  if (about !== approvedSha256) return null;
  return normalizeComparison(isObject(section.comparison) ? section.comparison : section);
}

/** The last published version from the registry entry of the plugin: `{version, sha256}`, or null for a first submission. */
export function baselineOf(registryEntry) {
  if (!isObject(registryEntry)) return null;
  const sha256 = typeof registryEntry.tarball_sha256 === "string" && SHA256.test(registryEntry.tarball_sha256) ? registryEntry.tarball_sha256 : null;
  const version = typeof registryEntry.tag === "string" && /^v[0-9A-Za-z.+-]{1,64}$/.test(registryEntry.tag) ? registryEntry.tag.slice(1) : null;
  return { version, sha256 };
}
