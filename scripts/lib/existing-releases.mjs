/**
 * The guard the release job puts in front of every read of a GitHub release that **already exists** (scripts/lib/signed-catalog.mjs says what is allowed and
 * why). It is the one place that decides, registers what it refuses, and finds the version a refused plugin or skill falls back to: its last signed one.
 *
 * Nothing here touches the network: the signed catalog is loaded by a function that is passed in (it is only called when a release is not simply the build of
 * this run, so the normal run does not even read it), and so is the description of a version.
 */
import { existingReleaseVerdict, lostSignedEntries, rolledBackEntries, signedVersionOf } from "./signed-catalog.mjs";

/**
 * @param options.loadSigned - `() => signedShaIndex|null`: reads the live catalog and **verifies its signature**; it throws when it cannot, and then the run stops (function)
 * @param options.log - Logs a line (function, default console.error)
 * @param options.annotate - Writes an error annotation (function, default: a GitHub one when GITHUB_ACTIONS is set)
 * @returns `{check, fallback, refusals}` (object)
 */
export function createExistingReleaseGuard({ loadSigned, log = console.error, annotate = defaultAnnotate }) {
  const refusals = [];
  const refuse = (kind, name, version, why) => {
    refusals.push({ kind, name, version, why });
    log(`${kind} ${name} ${version}: refused: ${why}`);
    annotate(`${kind} ${name} ${version} is not listed from its existing release`, why);
  };
  let signedLoaded = false;
  let signed = null;
  const signedIndex = () => {
    if (!signedLoaded) {
      signed = loadSigned();
      signedLoaded = true;
    }
    return signed;
  };
  return {
    refusals,
    refuse,

    /**
     * What the catalog about to be signed would lose from the signed references, whatever the reason (a refused release, a deleted one, a replaced asset).
     * Loads the reference (once) even when no release was refused: a deleted release leaves no refusal behind.
     *
     * @param input.listed - `kind:name` of what the catalog will list (Set<string>)
     * @param input.inRepository - `kind:name` this repository has (Set<string>)
     * @param input.onPurpose - `kind:name` left out on purpose (Set<string>)
     * @param input.isYanked - `(kind, name, version) => boolean` (function)
     * @param input.isPrerelease - Whether a version is a pre-release (function)
     * @returns `["plugin alpha", ...]` (string[])
     */
    lostSigned({ listed, inRepository, onPurpose, isYanked, isPrerelease }) {
      return lostSignedEntries({ signed: signedIndex(), listed, inRepository, onPurpose, isYanked, isPrerelease });
    },

    /**
     * What the catalog about to be signed would roll back to a version lower than the signed references have (a deleted newest release falls back to an older one).
     *
     * @param input.indexV2 - The final `index-v2.json` (object)
     * @param input.isYanked - `(kind, name, version) => boolean` (function)
     * @param input.isPinned - `(kind, name, version) => boolean` (function)
     * @returns `["plugin alpha 1.1.0 -> 1.0.0", ...]` (string[])
     */
    rolledBack({ indexV2, isYanked, isPinned }) {
      return rolledBackEntries({ signed: signedIndex(), indexV2, isYanked, isPinned });
    },

    /** The same verdict as `check`, registering nothing: for a read that has another way to be right. */
    peek({ kind, name, version, artifacts, local = null }) {
      const own = existingReleaseVerdict({ kind, name, version, artifacts, local, signed: null });
      return own.ok ? own : existingReleaseVerdict({ kind, name, version, artifacts, local, signed: signedIndex() });
    },

    /**
     * Whether the bytes of an existing release may be listed. A refusal is registered (the run ends red) and logged.
     *
     * @param input.local - `{tarballName: sha256}` of this run's build of the same version, or null (object|null)
     * @returns `{ok, via?, why?}` (object)
     */
    check({ kind, name, version, artifacts, local = null }) {
      // The normal run: the release is what this run built. No catalog is read for that.
      const own = existingReleaseVerdict({ kind, name, version, artifacts, local, signed: null });
      if (own.ok) return own;
      const verdict = existingReleaseVerdict({ kind, name, version, artifacts, local, signed: signedIndex() });
      if (!verdict.ok) refuse(kind, name, version, verdict.why);
      return verdict;
    },

    /**
     * The last signed version of a plugin or a skill, taken from its release when that release still holds the signed bytes: what a refused one stays at.
     * Null when the signed version is the refused one (its release was replaced: there is nothing legitimate to list), or its release does not verify.
     *
     * @param input.describe - `(version) => {artifacts: [{tarballName, sha256}], ...}|null`: describes the existing release of a version (function)
     * @returns What `describe` returned for the signed version, or null (object|null)
     */
    fallback({ kind, name, refusedVersion, describe }) {
      const listed = signedVersionOf(signedIndex(), kind, name);
      if (!listed || listed.version === refusedVersion) {
        log(`${kind} ${name}: nothing legitimate to keep (${listed ? `the signed version ${listed.version} is the refused one` : "it was never signed"}); it is left out of this catalog`);
        return null;
      }
      const described = describe(listed.version);
      if (!described) return null;
      const verdict = existingReleaseVerdict({ kind, name, version: listed.version, artifacts: described.artifacts, local: null, signed: signedIndex() });
      if (!verdict.ok) {
        refuse(kind, name, listed.version, verdict.why);
        return null;
      }
      log(`${kind} ${name}: stays at the signed version ${listed.version}`);
      return described;
    },
  };
}

function defaultAnnotate(title, message) {
  if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=${String(title).replace(/[\r\n%:,]/g, " ").slice(0, 150)}::${String(message).replace(/[\r\n%]/g, " ").slice(0, 400)}`);
}
