/**
 * What the release does before it builds a version that is published automatically (docs/plans/marketplace-auto-version-update.md, section 3):
 * reads `community-auto-updates.json`, picks the entries that take effect, and **verifies each new one again, with the marketplace's records**: the
 * submission, its scan record (`judgeCandidate` runs `checkScanRecord` on it itself), the publisher's rejections and the repository's state. The
 * required check cannot see any of that (it holds no credential); this is where the upload and the record are tied to the entry.
 *
 * It never throws: a problem is an entry that is skipped with its reason, and the approved version stays in the catalog.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { AUTO_UPDATES_FILE_NAME, AUTO_UPDATE_LIMITS, MINIMUM_SCAN_VERSIONS } from "./auto-update-constants.mjs";
import { approvedSourceDirectory, readAutoUpdatesFile, selectAutoUpdates } from "./auto-update-registry.mjs";
import { judgeCandidate, publisherWasRecentlyRejected } from "./auto-update.mjs";
import { communityReleaseTagFor, versionFromTag } from "./community-plugins.mjs";
import { SUBMISSION_RECORDS_PREFIX } from "./marketplace-submissions.mjs";
import { publishedBaseline } from "./scan-compare.mjs";
import { loadScanRecord } from "./scan-gate.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Every submission record of the marketplace (any status), for the publisher's rejections. Returns null when any of them cannot be read: the
 * caller then treats the publisher as recently rejected (the answer cannot be known).
 */
export function readAllSubmissionRecords(store, workDirectory) {
  try {
    const directory = join(workDirectory, "all-submission-records");
    rmSync(directory, { recursive: true, force: true });
    mkdirSync(directory, { recursive: true });
    store.download(SUBMISSION_RECORDS_PREFIX, directory, { only: "*.json" });
    const records = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const value = JSON.parse(readFileSync(join(directory, entry.name), "utf8"));
      if (!isObject(value)) return null;
      records.push(value);
    }
    return records;
  } catch {
    return null;
  }
}

/**
 * Verifies one new entry with the marketplace's records. Returns the failures as fixed sentences (empty when it holds).
 *
 * @param input.store - The marketplace store (`get`, `download`) (object)
 * @param input.update - The entry of the file (object)
 * @param input.registry - `community-plugins.json` (object)
 * @param input.state - The marketplace state with the automatic yanks (object)
 * @param input.entries - Every entry of the file (object[])
 * @param input.submissionRecords - From `readAllSubmissionRecords` (object[]|null)
 */
export function verifyUpdateAtRelease({ store, root, update, registry, state, entries, submissionRecords, workDirectory, now }) {
  try {
    const human = registry[update.plugin];
    const stored = store.get(`${SUBMISSION_RECORDS_PREFIX}${update.submission}.json`, join(workDirectory, `submission-${update.submission}.json`));
    if (!stored) return ["the submission of the entry is not in the marketplace"];
    const submission = JSON.parse(stored.bytes.toString("utf8"));
    if (!isObject(submission) || submission.id !== update.submission || submission.name !== update.plugin || submission.version !== update.version
      || submission.publisher !== update.publisher_slug || submission.sha256 !== update.upload_sha256) {
      return ["the submission is not the one the entry names (name, version, publisher or sha256)"];
    }
    const loaded = loadScanRecord(store, submission, workDirectory, new Date(now));
    if (!loaded.record) return [`the scan record cannot be used: ${loaded.problem}`];
    if (loaded.record.sha256 !== update.upload_sha256 || update.scan_sha256 !== loaded.record.sha256) return ["the scan record is not about the upload the entry names"];
    const published = publishedBaseline(store, update.plugin, human, state, workDirectory);
    const verdict = judgeCandidate({
      submission: { name: update.plugin, version: update.version, publisher: update.publisher_slug },
      record: loaded.record, sha256: update.upload_sha256, published, registryEntry: human, state,
      knownVersions: [versionFromTag(human.tag), ...entries.filter((other) => other.plugin === update.plugin && other.version !== update.version).map((other) => other.version)],
      publisherPluginNames: Object.keys(registry).filter((name) => registry[name]?.publisher_slug === update.publisher_slug),
      publisherRecentlyRejected: submissionRecords === null ? true : publisherWasRecentlyRejected({ records: submissionRecords, publisher: update.publisher_slug, now, windowMs: AUTO_UPDATE_LIMITS.publisherFlagWindowMs }),
      sourceDirectoryPresent: existsSync(approvedSourceDirectory(root, update.plugin, update.base_version)),
      now, maxRecordAgeMs: AUTO_UPDATE_LIMITS.recordMaxAgeToReleaseMs, minimums: MINIMUM_SCAN_VERSIONS,
    });
    return verdict.eligible ? [] : verdict.failed.map((failure) => `condition ${failure.condition}: ${failure.why}`);
  } catch (error) {
    return [`the entry could not be verified: ${String(error.message).slice(0, 120).replace(/[^\x20-\x7e]/g, "?")}`];
  }
}

/**
 * The entries of `community-auto-updates.json` that take effect in this release, as derived registry entries. With no entries (the file is missing or
 * empty) it returns an empty Map and touches nothing, so the release is the one that exists without this path.
 *
 * @param input.root - The repository root (string)
 * @param input.registry - `community-plugins.json` (object)
 * @param input.state - The marketplace state with the automatic yanks (object)
 * @param input.switchOn - `MARKETPLACE_AUTOUPDATE === "1"`, and not a catalog-only run (boolean)
 * @param input.store - The marketplace store, or null without marketplace access (object|null)
 * @param input.mirror - The blob mirror (`readMirrorNotes(tag)`), or null (object|null)
 * @returns `{derived, skipped}` (object)
 */
export function prepareAutoUpdates({ root, registry, state, now, switchOn, store, mirror, officialNames, workDirectory, log = console.error }) {
  const none = { derived: new Map(), skipped: [] };
  try {
    const { entries, ignored, problems } = readAutoUpdatesFile(join(root, AUTO_UPDATES_FILE_NAME), { knownPlugins: new Set(Object.keys(registry)), officialNames });
    for (const problem of problems) log(`auto-update: ${problem}`);
    for (const item of ignored) log(`auto-update: ${item.plugin} ${item.version ?? ""} ignored (${item.why})`);
    if (entries.length === 0) return none;
    const isReleased = (plugin, version) => mirror?.readMirrorNotes(communityReleaseTagFor(plugin, version)) != null;
    const selected = selectAutoUpdates({ registry, entries, state, now, switchOn, isReleased });
    for (const item of selected.skipped) log(`auto-update: ${item.plugin} ${item.version} is not used (${item.why})`);
    const derived = new Map();
    const skipped = [...selected.skipped];
    let submissionRecords;
    for (const [plugin, chosen] of selected.derived) {
      if (!chosen.released) {
        if (!store) { skipped.push({ plugin, version: chosen.update.version, why: "there is no access to the marketplace to verify it" }); continue; }
        submissionRecords ??= readAllSubmissionRecords(store, workDirectory);
        const failures = verifyUpdateAtRelease({ store, root, update: chosen.update, registry, state, entries, submissionRecords, workDirectory, now });
        if (failures.length > 0) {
          for (const why of failures) log(`auto-update: ${plugin} ${chosen.update.version} is not published: ${why}`);
          skipped.push({ plugin, version: chosen.update.version, why: failures[0] });
          continue;
        }
      }
      derived.set(plugin, chosen);
    }
    return { derived, skipped };
  } catch (error) {
    log(`auto-update: the automatic updates are not used (${String(error.message).slice(0, 120)})`);
    return none;
  }
}
