/**
 * Every number and minimum of the automatic publishing of a version-only update (docs/plans/marketplace-auto-version-update.md, section 5), in one
 * file. It is under `/scripts/`, which CODEOWNERS covers, so changing one is a reviewed change; the opener, the check and the release read it, and
 * nothing else holds a copy.
 */
export const AUTO_UPDATES_FILE_NAME = "community-auto-updates.json";
export const AUTO_UPDATES_SCHEMA = 1;
/** The most entries the file may hold; more are ignored (the release reads it in the signing job and must never choke on it). */
export const MAX_AUTO_UPDATE_ENTRIES = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;

export const AUTO_UPDATE_LIMITS = Object.freeze({
  perPluginPerDay: 1,
  perPublisherPerDay: 3,
  totalPerDay: 10,
  /** Automatic updates of one plugin in a row before a person has to review one (a reviewed update resets the count). */
  consecutivePerPlugin: 5,
  windowMs: DAY_MS,
  /** The largest patch step (and the patch a new minor or major may start at). */
  maxPatchStep: 10,
  /** How long an entry stays valid after its pull request is opened. */
  entryLifetimeMs: 7 * DAY_MS,
  /** The age of the scan record when the pull request is opened, and when the release uses it. */
  recordMaxAgeToOpenMs: 72 * HOUR_MS,
  recordMaxAgeToReleaseMs: 7 * DAY_MS,
  /** How long an open pull request of the opener holds its submission: after it the submission is back in the queue of people (and the opener closes the pull request). */
  claimMaxAgeMs: 72 * HOUR_MS,
  /** A rejection or suspension of the publisher this recent makes it flagged. */
  publisherFlagWindowMs: 30 * DAY_MS,
  /** The alarm starts at this share of a limit. */
  alertShare: 0.7,
  /** The largest source and the most files that are compared. */
  maxSourceFiles: 5000,
});

/**
 * The oldest scan that may feed the path, in the formats the scanner writes (a real 0.7.0 record: `report.ruleset` is `plugin-scan/<integer>`, `scanner`
 * is `graphrt-marketplace-scanner/<X.Y.Z>+rules.<hash>`, and `engine` names the engine build). The crate's version and the ruleset did not change with
 * the number-comparison fix of Graphrt/graphrt PR 309, so they cannot carry it; two things do:
 *
 * - `scanner`: the marketplace's own version, from `0.7.0` on (the first that writes `engine`);
 * - `engineRevs`: the git revisions of the engine that are known to hold the fix. A revision is a hash and cannot be ordered, so this is an
 *   allow-list: **a record whose `engine.rev` is not in it is not used**, and a newer engine is added here by a reviewed change (this file is
 *   code-owned). The first entry is the engine of marketplace 0.7.0 (PR 309 and 311), live on 2026-12-08.
 *
 * `ruleset` is the integer of `plugin-scan/<n>`. An empty list, a `null`, or any other format fails closed, and so does a record without `engine`.
 */
export const MINIMUM_SCAN_VERSIONS = Object.freeze({
  ruleset: 1,
  scanner: "0.7.0",
  engineRevs: Object.freeze(["65988d84f58a155ba2f8ffb352c4bb1d1cf96107"]),
});
