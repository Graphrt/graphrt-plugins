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
  /** A rejection or suspension of the publisher this recent makes it flagged. */
  publisherFlagWindowMs: 30 * DAY_MS,
  /** The alarm starts at this share of a limit. */
  alertShare: 0.7,
  /** The largest source and the most files that are compared. */
  maxSourceFiles: 5000,
});

/**
 * The oldest scan that may feed the path, in the formats the scanner writes (a real record: `report.ruleset` is `plugin-scan/<integer>`, `scanner` is
 * `graphrt-marketplace-scanner/<X.Y.Z>+rules.<hash>`): `ruleset` is that integer, `scanner` the `X.Y.Z` (the `+rules.` hash cannot be ordered and is
 * only checked for its shape). **The crate's version and the ruleset did not change with the number-comparison fix of Graphrt/graphrt PR 309, so
 * they cannot carry it; the scanner's own version can**: from 0.7.0 a record also has the `engine` field (name, version, rev, ruleset, report_schema,
 * comparison_schema), and a record without it is too old whatever the minimums are. So the owner sets `scanner` to `"0.7.0"` (or later) and `ruleset`
 * to the current integer. `null` means "not set yet": the condition then **fails closed**, so the path cannot run before they are set. A record whose
 * labels are not in those formats fails the condition too.
 */
export const MINIMUM_SCAN_VERSIONS = Object.freeze({ ruleset: null, scanner: null });
