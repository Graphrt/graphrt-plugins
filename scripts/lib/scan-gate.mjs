/**
 * The scan gate of the review queue (docs/plans/marketplace-publish-security.md, phase 1): a marketplace submission
 * becomes a review pull request only when the marketplace scanner left a complete scan record for the sha256 of its
 * archive, the record can be read and is not a rejection, and the archive this run downloads has that sha256. Every other
 * case is "do not open", with the reason: nothing here opens on a guess.
 *
 * A scan that did not finish (it failed, a layer did not run, a feed was stale, the engine did not read everything) is
 * not a reason to keep a submission from a person (design 4.3, rule 2: fail closed means human review): the gate lets it
 * through with `incomplete` sentences, and the report says so at the top and gives no label.
 *
 * The record is read as untrusted data in the sense that its shape is checked before anything is used: it comes from
 * a bucket that other principals can write to, and its text (file names, messages) comes from the archive itself.
 *
 * Shape of the records (Graphrt/graphrt-marketplace, src/scan/record.rs and src/publish.rs):
 * - the submission record has `upload_key` (`publish/uploads/<id>.tar.gz`) and, once scanned, `scan.record_key`
 *   (`publish/scans/<sha256>.json` or `publish/scans/submissions/<id>.json`);
 * - the scan record is `{schema: "graphrt.scan/1", sha256, scanned_at, feeds, layers, failure, baseline, diff, report}`
 *   and `report` is the engine's report (`verdict`, `complete`, `findings`, `capabilities`, `permissions_added`, and
 *   from the engine's PR 305 `files`).
 */
import { join } from "node:path";
import { sha256Hex } from "./plugin-package.mjs";

export const SCAN_RECORD_SCHEMA = "graphrt.scan/1";
export const SCAN_RECORDS_PREFIX = "publish/scans/";
const SUBMISSION_ID = /^[0-9]{8}-[0-9a-f]{12}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const FINDING_CLASSES = ["info", "review", "block"];
const VERDICTS = ["clean", "review", "reject"];
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
const MAX_FINDINGS = 5000;

/** `publish/scans/<sha256>.json` for these bytes, or the record of one submission. */
export function scanRecordKeysFor(submissionId, sha256) {
  return [`${SCAN_RECORDS_PREFIX}${sha256}.json`, `${SCAN_RECORDS_PREFIX}submissions/${submissionId}.json`];
}

/** The key of the archive of a submission when it is the one the marketplace writes, else null. */
export function uploadKeyOf(submission) {
  const expected = `publish/uploads/${submission.id}.tar.gz`;
  return submission.upload_key === expected ? expected : null;
}

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isStringOrAbsent = (value) => value === undefined || value === null || typeof value === "string";

/** The worst class of a list of findings. */
function worstClass(findings) {
  if (findings.some((finding) => finding.class === "block")) return "block";
  if (findings.some((finding) => finding.class === "review")) return "review";
  return "info";
}

/**
 * Checks that a scan record can be read and is about `sha256`, and what is missing for it to be complete. Reads no text
 * of the record for meaning, and `incomplete` holds fixed sentences only.
 *
 * @returns `{problem, rejected?}` (the record cannot be used) or `{record, incomplete}` (object)
 */
export function checkScanRecord(raw, { sha256 }) {
  if (!isObject(raw)) return { problem: "the scan record is not an object" };
  if (raw.schema !== SCAN_RECORD_SCHEMA) return { problem: "the scan record has a schema this workflow does not know" };
  if (raw.sha256 !== sha256) return { problem: "the scan record is about another archive (its sha256 is not the submission's)" };
  if (!isObject(raw.report)) return { problem: "the scan record has no report" };
  const { report } = raw;
  if (report.sha256 !== sha256) return { problem: "the report in the scan record is about another archive" };
  if (!VERDICTS.includes(report.verdict)) return { problem: "the scan record has no known verdict" };
  if (!Array.isArray(report.findings) || report.findings.length > MAX_FINDINGS) return { problem: "the scan record has no usable list of findings" };
  for (const finding of report.findings) {
    if (!isObject(finding) || typeof finding.code !== "string" || !FINDING_CLASSES.includes(finding.class) || typeof finding.message !== "string"
      || !isStringOrAbsent(finding.file) || !(finding.line === undefined || finding.line === null || Number.isInteger(finding.line))) {
      return { problem: "the scan record has a finding that is not well formed" };
    }
  }
  if (report.verdict === "reject" || worstClass(report.findings) === "block") return { problem: "the scan rejected this archive", rejected: true };
  // A verdict milder than its own findings is a record that disagrees with itself.
  if (report.verdict === "clean" && worstClass(report.findings) !== "info") return { problem: "the verdict of the scan record is milder than its findings" };
  if (report.files !== undefined && report.files !== null) {
    if (!Array.isArray(report.files) || report.files.some((file) => !isObject(file) || typeof file.path !== "string" || !SHA256.test(file.sha256 ?? ""))) {
      return { problem: "the per-file records of the scan record are not well formed" };
    }
  }
  const incomplete = [];
  if (raw.failure !== null && raw.failure !== undefined) incomplete.push("the scan failed before it finished");
  if (!isObject(raw.layers) || raw.layers.clamav !== true || raw.layers.yara !== true || raw.layers.osv !== true) incomplete.push("a scan layer (malware signatures, malware patterns or advisories) did not run");
  if (Array.isArray(raw.feeds) ? raw.feeds.some((feed) => !isObject(feed) || feed.stale !== false) : true) incomplete.push("a feed the scan depends on was stale or missing");
  if (report.complete !== true) incomplete.push("the scan did not read the whole archive");
  return { record: raw, incomplete };
}

function readJson(store, key, workDirectory) {
  const stored = store.get(key, join(workDirectory, `scan-${key.replace(/[^A-Za-z0-9]+/g, "_")}`));
  if (!stored) return { missing: true };
  if (stored.bytes.length > MAX_RECORD_BYTES) return { problem: "a record is larger than this workflow reads" };
  try {
    return { value: JSON.parse(stored.bytes.toString("utf8")) };
  } catch {
    return { problem: "a record is not JSON" };
  }
}

/**
 * Finds and checks the scan record of a submission. The record the submission names (`scan.record_key`) is the one
 * used, and it has to be one of the two keys the marketplace writes for it; without a name, the record of the
 * archive's sha256 is looked for.
 *
 * @returns `{record}` or `{problem, rejected?}` (object)
 */
export function loadScanRecord(store, submission, workDirectory) {
  if (!SUBMISSION_ID.test(submission.id ?? "")) return { problem: "the submission id is not one the marketplace makes" };
  if (!SHA256.test(submission.sha256 ?? "")) return { problem: "the submission has no sha256" };
  const allowed = scanRecordKeysFor(submission.id, submission.sha256);
  const named = submission.scan?.record_key;
  if (named !== undefined && named !== null && !allowed.includes(named)) return { problem: "the submission names a scan record at a place the marketplace does not write" };
  const candidates = named ? [named] : allowed;
  for (const key of candidates) {
    const read = readJson(store, key, workDirectory);
    if (read.missing) continue;
    if (read.problem) return { problem: read.problem };
    return checkScanRecord(read.value, { sha256: submission.sha256 });
  }
  return { problem: "there is no scan record for this archive" };
}

/**
 * The whole gate for one submission: the record, then the archive, whose sha256 is computed here.
 *
 * @returns `{ok: true, record, incomplete, uploadBytes}` or `{ok: false, problem, rejected?}` (object)
 */
export function evaluateScanGate(store, submission, workDirectory) {
  const loaded = loadScanRecord(store, submission, workDirectory);
  if (!loaded.record) return { ok: false, problem: loaded.problem, rejected: Boolean(loaded.rejected) };
  const key = uploadKeyOf(submission);
  if (!key) return { ok: false, problem: "the submission does not say where its archive is (upload_key)" };
  const stored = store.get(key, join(workDirectory, `${submission.id}.tar.gz`));
  if (!stored) return { ok: false, problem: "the archive of the submission is not in the marketplace uploads" };
  if (sha256Hex(stored.bytes) !== loaded.record.sha256) return { ok: false, problem: "the archive downloaded here does not have the sha256 of the scan record" };
  return { ok: true, record: loaded.record, incomplete: loaded.incomplete, uploadBytes: stored.bytes };
}
