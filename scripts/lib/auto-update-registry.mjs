/**
 * `community-auto-updates.json` as the release reads it (docs/plans/marketplace-auto-version-update.md, sections 2 and 3). The file is add-only and
 * outside CODEOWNERS; **the reader runs in the job that signs, so nothing in it may throw because of what the file holds**: a missing file is "no
 * updates", an unreadable or malformed one is "no updates" with an error annotation, and an entry that is not valid is skipped with its reason.
 *
 * What an entry does: it makes a **derived** registry entry for the plugin (the human entry with the new `tag`, the upload's `tarball_sha256` and the
 * new submission), which the community ingest builds from the **approved source with the version rewritten**, never from the upload. The listing
 * (name, status, risk, reviewer) stays the human entry's.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { AUTO_UPDATES_FILE_NAME } from "./auto-update-constants.mjs";
import { checkAutoUpdates, compareParsed, parseStableVersion, versionJumpAllowed } from "./auto-update.mjs";
import { MALWARE_PREFIX, isMalwareReason } from "./auto-yanks.mjs";
import { SUBMISSIONS_DIRECTORY_NAME, isSubmissionEntry, versionFromTag } from "./community-plugins.mjs";

const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * Reads the file and never throws. A missing file is no updates (no annotation); an unreadable one is no updates and a problem.
 *
 * @param path - The file (string)
 * @param options.knownPlugins - The names of the registry (Set)
 * @param options.officialNames - The first-party names (Set)
 * @returns `{entries, ignored, problems}` as `checkAutoUpdates` (object)
 */
export function readAutoUpdatesFile(path, { knownPlugins = new Set(), officialNames = new Set() } = {}) {
  if (!existsSync(path)) return { entries: [], ignored: [], problems: [] };
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8").replace(/^﻿/, ""));
  } catch {
    return { entries: [], ignored: [], problems: [`${AUTO_UPDATES_FILE_NAME} is not readable JSON; no automatic update is used`] };
  }
  return checkAutoUpdates(parsed, { knownPlugins, officialNames });
}

/** The reviewed source of a version of a plugin: `submissions/<name>/<version>`. */
export function approvedSourceDirectory(root, pluginName, version) {
  return join(root, SUBMISSIONS_DIRECTORY_NAME, pluginName, version);
}

/** The derived registry entry: the human entry's listing, the new version, the upload's sha256 and submission. */
export function derivedRegistryEntry(humanEntry, update) {
  return { ...humanEntry, submission: update.submission, tag: `v${update.version}`, tarball_sha256: update.upload_sha256 };
}

function yankedIn(state, name, version) {
  const plugin = Object.hasOwn(state?.plugins ?? {}, name) ? state.plugins[name] : null;
  return isObject(plugin?.yanked) && Object.hasOwn(plugin.yanked, version) ? plugin.yanked[version] : undefined;
}

/** Why an entry is not usable against the registry, or null: its base is the registry's current human entry and is not yanked. */
function baseProblem(registry, state, update) {
  const human = Object.hasOwn(registry ?? {}, update.plugin) ? registry[update.plugin] : null;
  if (!isObject(human)) return "the plugin is not in the registry";
  if (!isSubmissionEntry(human)) return "the registry entry is not a marketplace submission";
  if (versionFromTag(human.tag) !== update.base_version) return "its base is not the registry's current version";
  if (human.tarball_sha256 !== update.base_upload_sha256) return "its base upload is not the one the registry pins";
  if (human.publisher_slug !== update.publisher_slug) return "its publisher is not the registry entry's";
  if (yankedIn(state, update.plugin, update.base_version) !== undefined) return "its base version is yanked";
  const next = parseStableVersion(update.version);
  const base = parseStableVersion(update.base_version);
  if (!next || !base || compareParsed(next, base) <= 0) return "its version is not greater than its base";
  return null;
}

/**
 * Which entries of the file take effect, as derived registry entries. **A version that was already released stays** (its mirror exists): the
 * switch, the age of the entry and the limits decide only what is published **now**, never what the catalog already lists. A new one needs the
 * switch on and a `valid_until` that has not passed. Per plugin the highest usable version wins (the catalog lists one version per plugin).
 *
 * @param input.registry - `community-plugins.json` (object)
 * @param input.entries - `readAutoUpdatesFile(...).entries` (object[])
 * @param input.state - The marketplace state, automatic yanks included (object)
 * @param input.now - The time, in milliseconds (number)
 * @param input.switchOn - `MARKETPLACE_AUTOUPDATE === "1"` (boolean)
 * @param input.isReleased - `(plugin, version) => boolean`: the mirror of that version exists (function)
 * @returns `{derived, skipped}`: `derived` is a Map of plugin to `{entry, update, released}`; `skipped` is `[{plugin, version, why}]` (object)
 */
export function selectAutoUpdates({ registry, entries, state, now, switchOn, isReleased }) {
  const derived = new Map();
  const skipped = [];
  if (!Array.isArray(entries) || entries.length === 0) return { derived, skipped };
  const byPlugin = new Map();
  for (const update of entries) byPlugin.set(update.plugin, [...(byPlugin.get(update.plugin) ?? []), update]);
  for (const [plugin, updates] of byPlugin) {
    const ordered = [...updates].sort((left, right) => compareParsed(parseStableVersion(right.version), parseStableVersion(left.version)));
    const human = Object.hasOwn(registry ?? {}, plugin) ? registry[plugin] : null;
    const humanVersion = isObject(human) ? versionFromTag(human.tag) : null;
    for (const update of ordered) {
      const problem = baseProblem(registry, state, update);
      if (problem) { skipped.push({ plugin, version: update.version, why: problem }); continue; }
      // A yank of the derived version itself withdraws that version only: the approved base is what the catalog lists again.
      if (yankedIn(state, plugin, update.version) !== undefined) { skipped.push({ plugin, version: update.version, why: "its own version is yanked" }); continue; }
      const lower = [humanVersion, ...updates.filter((other) => compareParsed(parseStableVersion(other.version), parseStableVersion(update.version)) < 0).map((other) => other.version)]
        .map(parseStableVersion).filter(Boolean);
      const newest = lower.reduce((best, version) => (compareParsed(version, best) > 0 ? version : best), lower[0]);
      if (newest && !versionJumpAllowed(`${newest.major}.${newest.minor}.${newest.patch}`, update.version)) { skipped.push({ plugin, version: update.version, why: "its version jumps further than one step from the newest version" }); continue; }
      let released = false;
      try {
        released = isReleased(plugin, update.version) === true;
      } catch {
        released = false;
      }
      if (!released) {
        if (!switchOn) { skipped.push({ plugin, version: update.version, why: "the switch is off" }); continue; }
        if (!(update.validUntilMs >= now)) { skipped.push({ plugin, version: update.version, why: "the entry has expired" }); continue; }
      }
      if (derived.has(plugin)) { skipped.push({ plugin, version: update.version, why: "a higher version of the plugin is used" }); continue; }
      derived.set(plugin, { entry: derivedRegistryEntry(human, update), update, released });
    }
  }
  return { derived, skipped };
}

/** The reason of the yank of a version derived from a base that is yanked: of the malware class when the base's reason is. */
export function derivedYankReason(baseVersion, baseReason = null) {
  return isMalwareReason(baseReason) ? `${MALWARE_PREFIX}derived from ${baseVersion}, which is yanked as malware` : `derived from ${baseVersion}, which is yanked`;
}

/**
 * The yanks that follow a yanked base: **a yank of the base pulls the base and every version derived from it** (they share its source and its
 * lockfile), and a yank of a derived version pulls only that version (nothing here, and `selectAutoUpdates` lists the base again). Of the malware class
 * when the base's reason is. Pure: it reads the state and the entries, and needs no registry.
 *
 * @returns `{plugin: {version: reason}}`, built with own keys of known plugin names only (object)
 */
export function derivedYanks({ entries, state }) {
  const yanks = {};
  for (const update of Array.isArray(entries) ? entries : []) {
    const baseReason = yankedIn(state, update.plugin, update.base_version);
    if (baseReason === undefined) continue;
    yanks[update.plugin] = { ...(Object.hasOwn(yanks, update.plugin) ? yanks[update.plugin] : {}), [update.version]: derivedYankReason(update.base_version, baseReason) };
  }
  return yanks;
}

/** `{plugin: [versions]}` of the keys of the file: the versions `applyMarketplaceState` may drop from a yank or a pin instead of stopping the signing. */
export function derivedVersionsOf(entries) {
  const versions = {};
  for (const update of Array.isArray(entries) ? entries : []) versions[update.plugin] = [...(Object.hasOwn(versions, update.plugin) ? versions[update.plugin] : []), update.version];
  return versions;
}
