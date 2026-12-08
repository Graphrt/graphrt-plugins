/**
 * `marketplace-state.json`: what the marketplace head says beyond "these versions exist" (docs/plans/marketplace-service.md,
 * phase 2). Reviewed in pull requests, applied by the release workflow, signed into the head:
 *
 * ```json
 * {
 *   "plugins": {
 *     "duckdb": {
 *       "yanked": { "0.1.0": "native binding missing on Windows" },
 *       "deprecated": "Use duckdb-query instead",
 *       "stable": "0.1.1",
 *       "beta": null
 *     }
 *   },
 *   "skills": {}
 * }
 * ```
 *
 * - `yanked`: version -> reason. Clients refuse new installs of it and auto-update never picks it; installed copies
 *   are warned about. Only versions the head pins can be yanked. Removing a line un-yanks it.
 * - `deprecated`: why the plugin should not be used any more (shown by clients), or null.
 * - `stable` / `beta`: pin a channel to an earlier version (a rollback) instead of the newest one. Must be pinned,
 *   not yanked, and of that channel (a beta pointer may name a stable version).
 *
 * The file is the only source of human yanks and deprecations: a name it does not list has none. The automatic path adds yanks in
 * `marketplace-auto-yanks.json` (auto-yanks.mjs), which `readMarketplaceState` merges into `yanked` (a version in both keeps the human's
 * reason) and also lists as `autoYanked`, so that an automatic entry that names something the head does not pin is dropped with an
 * error annotation instead of stopping the head from being signed.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";
import { AUTO_UPDATES_FILE_NAME } from "./auto-update-constants.mjs";
import { derivedVersionsOf, derivedYanks, readAutoUpdatesFile } from "./auto-update-registry.mjs";
import { AUTO_YANKS_PATH, isMalwareReason, readAutoYanks, reportIgnored, securityReasonProblem } from "./auto-yanks.mjs";
import { listPluginNames } from "./plugin-package.mjs";
import { CHANNELS, channelForVersion, compareSemver } from "./marketplace.mjs";

export const MARKETPLACE_STATE_FILE_NAME = "marketplace-state.json";
export const MARKETPLACE_STATE_PATH = join(REPO_ROOT, MARKETPLACE_STATE_FILE_NAME);
const AUTO_UPDATES_PATH = join(REPO_ROOT, AUTO_UPDATES_FILE_NAME);
const MAX_REASON_LENGTH = 500;
const SECTIONS = ["plugins", "skills"];
const ENTRY_KEYS = new Set(["yanked", "deprecated", "stable", "beta"]);

/**
 * Reads and checks the shape of marketplace-state.json (not whether the versions exist: see applyMarketplaceState).
 *
 * @param filePath - The file (string, default: the repo's)
 * @returns `{plugins, skills}` (object); empty sections when the file does not exist
 * @throws Error - Listing every shape problem
 */
export function readMarketplaceState(filePath = MARKETPLACE_STATE_PATH, autoYanksPath = filePath === MARKETPLACE_STATE_PATH ? AUTO_YANKS_PATH : null, officialNames = autoYanksPath ? new Set(listPluginNames()) : new Set(), autoUpdatesPath = filePath === MARKETPLACE_STATE_PATH ? AUTO_UPDATES_PATH : null) {
  let text;
  try {
    text = readFileSync(filePath, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return { plugins: {}, skills: {} };
    throw error;
  }
  const state = JSON.parse(text);
  const problems = findStateShapeProblems(state);
  if (problems.length > 0) throw new Error(`${MARKETPLACE_STATE_FILE_NAME} is not valid:\n  ${problems.join("\n  ")}`);
  return withAutoYanks({ plugins: state.plugins ?? {}, skills: state.skills ?? {} }, autoYanksPath, officialNames, autoUpdatesPath);
}

/**
 * Merges the automatic yanks into a state: the same object when there are none (so what is built from it does not change by a byte), else a
 * copy whose `yanked` also has them and whose `autoYanked` says which they are.
 */
function withAutoYanks(state, autoYanksPath, officialNames, autoUpdatesPath = null) {
  if (!autoYanksPath) return state;
  const { plugins: auto, ignored } = readAutoYanks(autoYanksPath, { officialNames });
  reportIgnored(ignored);
  const plugins = { ...state.plugins };
  const merged = { ...auto };
  const mergeYanks = (yanks) => {
    for (const [name, versions] of Object.entries(yanks)) {
      const entry = Object.hasOwn(plugins, name) ? plugins[name] : {};
      plugins[name] = { ...entry, yanked: { ...versions, ...(entry.yanked ?? {}) } };
      merged[name] = { ...(Object.hasOwn(merged, name) ? merged[name] : {}), ...versions };
    }
  };
  mergeYanks(auto);
  // A version that was derived (published automatically) from a base that is yanked as malware is yanked too: they share the base's lockfile. Read
  // with the same never-throwing reader the release uses; a missing or empty file adds nothing and leaves the state the same object.
  let derivedVersions = null;
  if (autoUpdatesPath) {
    const { entries, problems } = readAutoUpdatesFile(autoUpdatesPath, { knownPlugins: new Set(Object.keys(plugins)), officialNames });
    for (const problem of problems) reportIgnored([problem]);
    mergeYanks(derivedYanks({ entries, state: { plugins } }));
    if (entries.length > 0) derivedVersions = derivedVersionsOf(entries);
  }
  if (Object.keys(merged).length === 0 && !derivedVersions) return state;
  return { ...state, plugins, ...(Object.keys(merged).length > 0 ? { autoYanked: merged } : {}), ...(derivedVersions ? { derivedVersions } : {}) };
}

const isReason = (value) => typeof value === "string" && value.trim() !== "" && value.length <= MAX_REASON_LENGTH && !/[\u0000-\u001f]/.test(value);

/** @returns Shape problems of a parsed state document, empty when it is fine (string[]) */
export function findStateShapeProblems(state) {
  if (state === null || typeof state !== "object" || Array.isArray(state)) return ["the file must hold a JSON object"];
  const problems = [];
  for (const key of Object.keys(state)) if (!SECTIONS.includes(key) && key !== "$comment") problems.push(`unknown key \`${key}\` (plugins, skills)`);
  for (const section of SECTIONS) {
    const entries = state[section] ?? {};
    if (entries === null || typeof entries !== "object" || Array.isArray(entries)) {
      problems.push(`\`${section}\` must be an object`);
      continue;
    }
    for (const [name, entry] of Object.entries(entries)) {
      const label = `${section}.${name}`;
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(name)) problems.push(`${label}: not a plugin or skill name`);
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
        problems.push(`${label}: must be an object`);
        continue;
      }
      for (const key of Object.keys(entry)) if (!ENTRY_KEYS.has(key)) problems.push(`${label}: unknown key \`${key}\` (yanked, deprecated, stable, beta)`);
      const yanked = entry.yanked ?? {};
      if (yanked === null || typeof yanked !== "object" || Array.isArray(yanked)) problems.push(`${label}.yanked: must map versions to reasons`);
      else {
        for (const [version, reason] of Object.entries(yanked)) {
          if (!isSemver(version)) problems.push(`${label}.yanked: \`${version}\` is not a version`);
          if (!isReason(reason)) problems.push(`${label}.yanked.${version}: the reason must be one line of 1 to ${MAX_REASON_LENGTH} characters`);
          else if (securityReasonProblem(reason)) problems.push(`${label}.yanked.${version}: ${securityReasonProblem(reason)}`);
        }
      }
      if (entry.deprecated !== undefined && entry.deprecated !== null && !isReason(entry.deprecated)) {
        problems.push(`${label}.deprecated: a reason of 1 to ${MAX_REASON_LENGTH} characters, or null`);
      }
      for (const channel of CHANNELS) {
        const pointer = entry[channel];
        if (pointer === undefined || pointer === null) continue;
        if (!isSemver(pointer)) problems.push(`${label}.${channel}: \`${pointer}\` is not a version`);
        else if (channel === "stable" && channelForVersion(pointer) !== "stable") problems.push(`${label}.stable: \`${pointer}\` is a pre-release`);
      }
    }
  }
  return problems;
}

function isSemver(version) {
  try {
    channelForVersion(version);
    return true;
  } catch {
    return false;
  }
}

/** The newest pinned, not yanked version of `channel` (`beta` may also take a stable one newer than nothing). */
function newestAvailable(headEntry, channel, yanked) {
  const candidates = Object.keys(headEntry.statements ?? {})
    .filter((version) => !yanked[version] && channelForVersion(version) === channel)
    .sort(compareSemver);
  return candidates.at(-1) ?? null;
}

/**
 * Applies the state to a head (a new object; the input is not changed):
 *
 * - every name's `yanked` and `deprecated` become the state's (none when it is not listed);
 * - a channel pointer is the state's override, else the current pointer; when that version is yanked, the newest
 *   pinned version of the channel that is not yanked (or null);
 * - a `beta` pointer that is not newer than `stable` becomes null (clients then use stable).
 *
 * @returns The head (object)
 * @throws Error - When the state names a plugin or version the head does not pin, or a pointer it cannot use
 */
export function applyMarketplaceState(head, state) {
  const problems = [];
  const dropped = [];
  const pinsDropped = [];
  const next = { ...head };
  for (const section of SECTIONS) {
    const headSection = head[section] ?? {};
    const stateSection = state?.[section] ?? {};
    // An automatic yank that names a plugin or version the head does not pin is dropped (annotated), not an error that stops the signing.
    const autoSection = section === "plugins" ? state?.autoYanked ?? {} : {};
    // The versions of `community-auto-updates.json`: published automatically, so they may be gone from the head (their base was yanked, or they were
    // yanked themselves and the catalog lists the base again). A yank or a pin that names one is let go (annotated), never a reason to stop the signing.
    const derivedSection = section === "plugins" ? state?.derivedVersions ?? {} : {};
    const isDerived = (name, version) => Object.hasOwn(derivedSection, name) && derivedSection[name].includes(version);
    const isAutoYanked = (name, version) => Object.hasOwn(autoSection, name) && Object.hasOwn(autoSection[name], version);
    for (const name of Object.keys(stateSection)) {
      if (Object.hasOwn(headSection, name)) continue;
      // A plugin the automatic path withheld (its listed version is yanked as malware) is not in the head at all: whatever else the state says about
      // it (a person's yank of its other version, a pin, a deprecation) has nothing to apply to, and the yank wins.
      if (Object.hasOwn(autoSection, name)) {
        for (const version of Object.keys(state.plugins[name].yanked ?? {})) dropped.push(`${name}@${version}`);
        continue;
      }
      problems.push(`${section}.${name}: not in the marketplace`);
    }
    next[section] = Object.fromEntries(Object.entries(headSection).map(([name, headEntry]) => {
      const stateEntry = Object.hasOwn(stateSection, name) ? stateSection[name] : {};
      const yanked = { ...(stateEntry.yanked ?? {}) };
      for (const version of Object.keys(yanked)) {
        if (headEntry.statements?.[version]) continue;
        if (isAutoYanked(name, version) || isDerived(name, version)) {
          delete yanked[version];
          dropped.push(`${name}@${version}`);
        } else problems.push(`${section}.${name}.yanked: ${version} is not published`);
      }
      const entry = { ...headEntry, yanked, deprecated: stateEntry.deprecated ?? null };
      for (const channel of CHANNELS) {
        const override = stateEntry[channel];
        if (override !== undefined && override !== null) {
          // A person's pin on a version that the automatic path yanked as malware: the yank wins and the pin is let go (annotated), so the
          // head is still signed; the pointer falls to the newest version that is not yanked. A pin on a version a person yanked is still an error.
          if ((yanked[override] && autoSection[name]?.[override] === yanked[override]) || (isDerived(name, override) && (!headEntry.statements?.[override] || yanked[override]))) {
            pinsDropped.push(`${name} ${channel} pin ${override}`);
          } else {
            if (!headEntry.statements?.[override]) problems.push(`${section}.${name}.${channel}: ${override} is not published`);
            else if (yanked[override]) problems.push(`${section}.${name}.${channel}: ${override} is yanked`);
            entry[channel] = override;
            continue;
          }
        }
        const current = headEntry[channel] ?? null;
        entry[channel] = current !== null && !yanked[current] ? current : newestAvailable(headEntry, channel, yanked);
      }
      if (entry.beta !== null && entry.stable !== null && compareSemver(entry.beta, entry.stable) <= 0) entry.beta = null;
      return [name, entry];
    }));
  }
  if (problems.length > 0) throw new Error(`${MARKETPLACE_STATE_FILE_NAME} does not match the marketplace:\n  ${problems.join("\n  ")}`);
  if (dropped.length > 0) reportIgnored(dropped.map((entry) => `an automatic yank of ${entry.slice(0, 80)} names a version the head does not pin: ignored`));
  if (pinsDropped.length > 0) reportIgnored(pinsDropped.map((entry) => `${entry.slice(0, 100)} is yanked as malware by the automatic path: the pin is let go and the pointer moves to the newest version that is not yanked`));
  return next;
}

/**
 * The names whose channel pointers the state may move away from what index-v2.json lists (overridden or yanked):
 * the head-vs-index and API-vs-index checks leave them out.
 *
 * @returns `plugin/<name>` and `skill/<name>` keys (Set<string>)
 */
export function namesMovedByState(state) {
  const moved = new Set();
  for (const [section, kind] of [["plugins", "plugin"], ["skills", "skill"]]) {
    for (const [name, entry] of Object.entries(state?.[section] ?? {})) {
      const hasYanks = Object.keys(entry.yanked ?? {}).length > 0;
      if (hasYanks || entry.stable || entry.beta) moved.add(`${kind}/${name}`);
    }
  }
  return moved;
}

/**
 * Keeps yanked versions out of the static catalog (`index.json`, `index-v2.json`). The static format has no yank
 * field, and older CLI and Desktop releases read nothing else, so a yanked official version is left out of it: the
 * plugin is no longer listed there (as for a plugin without a stable release), installed copies keep working because
 * they run from the user's own files, and the marketplace still serves the plugin's other channel.
 *
 * @param releasedPlugins - Entries with a `catalogEntry` (name, version, source) (object[])
 * @param state - The parsed marketplace-state.json (object)
 * @param communitySource - The `source` value of community entries, which this file never yanks (string)
 * @returns `{kept, withheld}`: the entries to list, and `name@version` of those left out (object)
 */
export function withholdYankedFromStaticCatalog(releasedPlugins, state, communitySource = "community") {
  const kept = [];
  const withheld = [];
  for (const releasedPlugin of releasedPlugins) {
    const { name, version, source } = releasedPlugin.catalogEntry;
    if (source !== communitySource && state?.plugins?.[name]?.yanked?.[version]) withheld.push(`${name}@${version}`);
    else kept.push(releasedPlugin);
  }
  return { kept, withheld };
}

/**
 * Keeps a community version out of the static catalog when it is yanked as malware (a reason that starts with `security:malware: `, by a person
 * in `marketplace-state.json` or by the automatic path). `withholdYankedFromStaticCatalog` leaves community entries alone because the
 * file never yanked them; the community entries are appended to the catalog after that filter, so a malware yank of a third-party plugin
 * did not reach the clients that read only the static catalog. A community version with an ordinary yank is still listed.
 *
 * @param communityPlugins - Entries with a `catalogEntry` (name, version) (object[])
 * @param state - The parsed state, with the automatic yanks merged (object)
 * @returns `{kept, withheld}`: the entries to list, and `name@version` of those left out (object)
 */
export function withholdMalwareFromCommunity(communityPlugins, state) {
  const kept = [];
  const withheld = [];
  for (const communityPlugin of communityPlugins) {
    const { name, version } = communityPlugin.catalogEntry;
    if (isMalwareReason(state?.plugins?.[name]?.yanked?.[version])) withheld.push(`${name}@${version}`);
    else kept.push(communityPlugin);
  }
  return { kept, withheld };
}
