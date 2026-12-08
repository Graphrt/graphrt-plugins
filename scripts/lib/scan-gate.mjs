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
const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PUBLISHER_SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/;
const VERSION = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;
const FINDING_CLASSES = ["info", "review", "block"];
const VERDICTS = ["clean", "review", "reject"];
const MAX_RECORD_BYTES = 8 * 1024 * 1024;
/** The marketplace calls a feed stale after 48 hours (design 4.3 rule 2); a scan older than that was made with feeds it would not accept now. */
const MAX_RECORD_AGE_MS = 48 * 60 * 60 * 1000;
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
export function checkScanRecord(raw, { sha256, now = new Date() }) {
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
  if (report.permissions_added !== undefined && report.permissions_added !== null
    && (!Array.isArray(report.permissions_added) || report.permissions_added.some((item) => !isObject(item) || typeof item.group !== "string" || typeof item.item !== "string"))) {
    return { problem: "permissions_added of the scan record is not well formed" };
  }
  const incomplete = [];
  const scannedAt = typeof raw.scanned_at === "string" ? Date.parse(raw.scanned_at) : Number.NaN;
  if (!Number.isFinite(scannedAt)) incomplete.push("the time of the scan cannot be read");
  else if (now.getTime() - scannedAt > MAX_RECORD_AGE_MS) incomplete.push("the scan is older than 48 hours, the age at which the marketplace calls its feeds stale");
  else if (scannedAt - now.getTime() > 60 * 60 * 1000) incomplete.push("the scan is dated in the future");
  if (isObject(raw.baseline) && raw.baseline.state === "unavailable") incomplete.push("the scan could not read the last published version, so it compared nothing with it");
  if (raw.failure !== null && raw.failure !== undefined) incomplete.push("the scan failed before it finished");
  if (!isObject(raw.layers) || raw.layers.clamav !== true || raw.layers.yara !== true || raw.layers.osv !== true) incomplete.push("a scan layer (malware signatures, malware patterns or advisories) did not run");
  if (!Array.isArray(raw.feeds) || raw.feeds.length === 0 || raw.feeds.some((feed) => !isObject(feed) || feed.stale !== false)) incomplete.push("a feed the scan depends on was stale or missing");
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

/** Whether the fields of the submission record that end up in branch names, titles, paths and the pull request body are safe. */
export function submissionIdentityProblem(submission) {
  if (!SUBMISSION_ID.test(submission?.id ?? "")) return "the submission id is not one the marketplace makes";
  if (!SHA256.test(submission.sha256 ?? "")) return "the submission has no sha256";
  if (!PLUGIN_NAME.test(submission.name ?? "") || !PUBLISHER_SLUG.test(submission.publisher ?? "") || !VERSION.test(submission.version ?? "")) return "the submission's name, publisher or version is not one the marketplace accepts";
  return null;
}

/** The id for a log line or a workflow command: the id when it is well formed, else a fixed word. */
export function printableId(submission) {
  return SUBMISSION_ID.test(submission?.id ?? "") ? submission.id : "(invalid id)";
}

/**
 * Finds and checks the scan record of a submission: the one the submission names in `scan.record_key`, which has to be one of
 * the two keys the marketplace writes for it. A submission that names none (no scan yet, or a provisional decision made
 * without a record, `record_key: ""`) is waiting, and no record is looked for under its sha256: that one may have been made
 * for another baseline.
 *
 * @returns `{record, incomplete}` or `{problem, kind}` with kind `waiting` (no record yet), `rejected` or `invalid` (object)
 */
export function loadScanRecord(store, submission, workDirectory, now = new Date()) {
  const identity = submissionIdentityProblem(submission);
  if (identity) return { problem: identity, kind: "invalid" };
  const named = submission.scan?.record_key;
  if (named === undefined || named === null || named === "") return { problem: "there is no scan record for this archive yet", kind: "waiting" };
  if (!scanRecordKeysFor(submission.id, submission.sha256).includes(named)) return { problem: "the submission names a scan record at a place the marketplace does not write", kind: "invalid" };
  const read = readJson(store, named, workDirectory);
  if (read.missing) return { problem: "the scan record the submission names is not there", kind: "waiting" };
  if (read.problem) return { problem: read.problem, kind: "invalid" };
  const checked = checkScanRecord(read.value, { sha256: submission.sha256, now });
  if (checked.record) return checked;
  return { problem: checked.problem, kind: checked.rejected ? "rejected" : "invalid" };
}

/**
 * The whole gate for one submission: the record, then the archive, whose sha256 is computed here.
 *
 * @returns `{ok: true, record, incomplete, uploadBytes}` or `{ok: false, problem, rejected?}` (object)
 */
export function evaluateScanGate(store, submission, workDirectory, now = new Date()) {
  const loaded = loadScanRecord(store, submission, workDirectory, now);
  if (!loaded.record) return { ok: false, problem: loaded.problem, kind: loaded.kind, rejected: loaded.kind === "rejected" };
  const key = uploadKeyOf(submission);
  if (!key) return { ok: false, kind: "invalid", problem: "the submission does not say where its archive is (upload_key)" };
  const stored = store.get(key, join(workDirectory, `${submission.id}.tar.gz`));
  if (!stored) return { ok: false, kind: "invalid", problem: "the archive of the submission is not in the marketplace uploads" };
  if (sha256Hex(stored.bytes) !== loaded.record.sha256) return { ok: false, kind: "invalid", problem: "the archive downloaded here does not have the sha256 of the scan record" };
  return { ok: true, record: loaded.record, incomplete: loaded.incomplete, uploadBytes: stored.bytes };
}
