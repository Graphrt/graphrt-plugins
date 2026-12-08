/**
 * What the release job may list from a GitHub release that **already exists** (docs/plans/owner-steps-automatic-paths.md, F1).
 *
 * The release job lists in the signed catalog the tarball of a release that exists, from the bytes of that release. Anyone who can write to the repository
 * (a person, or a GitHub App with Contents write such as the review queue's) can create a release `<plugin>-v<next version>` with hostile bytes before the
 * bump of that version merges, and the next run would sign them. So the bytes of an existing release are listed only when **one of two things holds**:
 *
 * - they are **the build of this very run** (the sha256 of the tarball equals the one the job built from the repository's source), or
 * - they are **already in the live signed catalog**: the same name, version and sha256 are listed in the `index-v2.json` that the release job itself signed
 *   before (read from the catalog release and **verified with the committed public keys**, since the catalog release can be written to as well).
 *
 * Anything else is refused for that plugin (or skill): an error that says so, the plugin keeps its last signed version, the other plugins are released,
 * and the run ends red.
 */

const SHA256 = /^[0-9a-f]{64}$/;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A release the job would not list, and why. */
export class UntrustedReleaseError extends Error {}

/** The name of the release asset a signed `tarball_url` points at, or null. */
function assetNameOf(url) {
  if (typeof url !== "string") return null;
  try {
    const name = decodeURIComponent(new URL(url).pathname.split("/").pop() ?? "");
    return name === "" ? null : name;
  } catch {
    return null;
  }
}

/** `{assetName: sha256}` of the tarballs one signed entry lists: its own and its platforms' (a plugin with a tarball per platform). */
export function signedAssetsOf(entry, withPlatforms = true) {
  const assets = {};
  const add = (build) => {
    const name = assetNameOf(build?.tarball_url);
    if (name !== null && SHA256.test(build?.sha256 ?? "")) assets[name] = build.sha256;
  };
  add(entry);
  if (withPlatforms && isObject(entry?.platforms)) for (const build of Object.values(entry.platforms)) add(build);
  return assets;
}

/**
 * The tarballs the signed references list, per plugin and per skill, **by the name of the release asset**: a platform tarball is signed under its own name, so
 * an asset of one platform that carries the bytes of another is not what was signed. It never throws: what is not shaped like a catalog lists nothing.
 *
 * @param indexV2 - The parsed, signature-verified `index-v2.json` (object|null)
 * @param marketplace - From `readMarketplaceSignedShas`: `{assets, stable}`: `name@version` to `{assetName: sha256}` for every version of the signed marketplace head, and `kind:name` to the version
 *   the head points `stable` at (object)
 * @returns `{plugins, skills, versions, names}`: Maps of name to `{version, assets}` for the versions of the static catalog, `kind:name@version` to the `Map` of
 *   asset name to sha256 of every signed version, and the Set of `kind:name` of everything signed (object)
 */
export function signedShaIndex(indexV2, marketplace = {}) {
  const marketplaceAssets = marketplace instanceof Map ? marketplace : marketplace.assets ?? new Map();
  const headStable = marketplace instanceof Map ? new Map() : marketplace.stable ?? new Map();
  const plugins = new Map();
  const skills = new Map();
  const versions = new Map();
  const names = new Set();
  const addVersion = (key, assets) => {
    const known = versions.get(key) ?? new Map();
    for (const [assetName, sha256] of Object.entries(assets)) if (SHA256.test(sha256 ?? "")) known.set(assetName, sha256);
    versions.set(key, known);
    names.add(key.slice(0, key.lastIndexOf("@")));
  };
  for (const [key, assets] of marketplaceAssets) addVersion(key, isObject(assets) ? assets : {});
  const collect = (target, list, kind) => {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!isObject(entry) || typeof entry.name !== "string" || typeof entry.version !== "string") continue;
      const assets = signedAssetsOf(entry, kind === "plugin");
      target.set(entry.name, { version: entry.version, assets });
      addVersion(`${kind}:${entry.name}@${entry.version}`, assets);
    }
  };
  collect(plugins, indexV2?.plugins, "plugin");
  collect(skills, indexV2?.skills, "skill");
  // The version a refused plugin falls back to: the static catalog can be replayed (an older `index-v2.json` is validly signed and has no expiry), the signed head
  // cannot (it expires and its `seq` only grows), so a version that the head points `stable` at is never replaced by an older one of the static catalog.
  for (const [kind, target] of [["plugin", plugins], ["skill", skills]]) {
    for (const [name, entry] of target) {
      const pointed = headStable.get(`${kind}:${name}`);
      if (typeof pointed === "string" && versions.has(`${kind}:${name}@${pointed}`) && (compareVersions(pointed, entry.version) ?? 0) > 0) target.set(name, { version: pointed, assets: Object.fromEntries(versions.get(`${kind}:${name}@${pointed}`)) });
    }
    for (const [key, pointed] of headStable) {
      const [headKind, ...rest] = key.split(":");
      const name = rest.join(":");
      if (headKind === kind && typeof pointed === "string" && !target.has(name) && versions.has(`${kind}:${name}@${pointed}`)) target.set(name, { version: pointed, assets: Object.fromEntries(versions.get(`${kind}:${name}@${pointed}`)) });
    }
  }
  return { plugins, skills, versions, names };
}

/**
 * Whether the bytes of an existing release may be listed.
 *
 * @param input.kind - `"plugin"` or `"skill"` (string)
 * @param input.version - The version of the release (string)
 * @param input.artifacts - `[{tarballName, sha256}]`: what the release holds (object[])
 * @param input.local - `{tarballName: sha256}` of this run's own build of the same version, or null when there is none (object|null)
 * @param input.signed - `signedShaIndex(...)`, or null when there is no live catalog yet (object|null)
 * @returns `{ok: true, via}` with `via` `"build"` or `"signed"`, or `{ok: false, why}` (object)
 */
export function existingReleaseVerdict({ kind, name, version, artifacts, local, signed }) {
  if (!Array.isArray(artifacts) || artifacts.length === 0) return { ok: false, why: `${kind} ${name} ${version}: the existing GitHub release holds no tarball to check` };
  const equalsBuild = isObject(local) && artifacts.every(({ tarballName, sha256 }) => Object.hasOwn(local, tarballName) && local[tarballName] === sha256);
  if (equalsBuild) return { ok: true, via: "build" };
  const listed = signed?.versions?.get(`${kind === "skill" ? "skill" : "plugin"}:${name}@${version}`);
  if (listed && artifacts.every(({ tarballName, sha256 }) => listed.get(tarballName) === sha256)) return { ok: true, via: "signed" };
  const wording = isObject(local) ? "differs from this run's build and is not what the signed catalog lists" : "is not what the signed catalog lists";
  return { ok: false, why: `${kind} ${name} ${version}: the existing GitHub release ${wording} (its tarball was not made by this run and was never signed)` };
}

/** The last version the signed catalog lists for a plugin or a skill, `{version, shas}`, or null. */
export function signedVersionOf(signed, kind, name) {
  return signed?.[kind === "skill" ? "skills" : "plugins"]?.get(name) ?? null;
}

/**
 * What the catalog about to be signed would lose: every plugin and skill the signed references list (the live `index-v2.json` and the signed marketplace head)
 * that it does not list, except what was left out **on purpose**. A catalog is never signed or uploaded when it loses one: whoever can replace or delete a
 * release (anyone with Contents write) could otherwise pull a plugin out of the catalog, by a refused release or by a deleted one.
 *
 * Only what has a stable version is expected in the static catalog (a plugin with betas only is in the marketplace's beta channel, not in the static indexes).
 *
 * @param input.signed - `signedShaIndex(...)` or null (no reference: nothing is lost) (object|null)
 * @param input.listed - `kind:name` of every plugin and skill the catalog will list (Set<string>)
 * @param input.inRepository - `kind:name` of the plugins and skills this repository has (official, community registry, skills): one it does not have any more was removed by a commit (Set<string>)
 * @param input.onPurpose - `kind:name` left out by a decision that is visible elsewhere: yanked or malware versions, skipped entries (Set<string>)
 * @param input.isYanked - `(kind, name, version) => boolean`: the version is yanked in `marketplace-state.json`; a plugin whose **current** signed version is yanked is left out on purpose, with or without a release to read (function)
 * @param input.isPrerelease - Whether a version is a pre-release (function)
 * @returns `["plugin alpha", ...]` (string[])
 */
export function lostSignedEntries({ signed, listed, inRepository, onPurpose, isYanked = () => false, isPrerelease }) {
  const stableVersions = new Map();
  for (const key of signed?.versions?.keys() ?? []) {
    const at = key.lastIndexOf("@");
    const nameKey = key.slice(0, at);
    const version = key.slice(at + 1);
    if (!isPrerelease(version)) stableVersions.set(nameKey, [...(stableVersions.get(nameKey) ?? []), version]);
  }
  const lost = [];
  for (const [nameKey, versions] of stableVersions) {
    const [kind, ...rest] = nameKey.split(":");
    const name = rest.join(":");
    if (!inRepository.has(nameKey) || listed.has(nameKey) || onPurpose.has(nameKey)) continue;
    // On purpose only when the version the signed references have **now** is the one that was yanked; a yank of an older version does not take the plugin out of the catalog.
    const current = signedVersionOf(signed, kind, name)?.version ?? versions.reduce((newest, version) => ((compareVersions(version, newest) ?? 0) > 0 ? version : newest));
    if (isYanked(kind, name, current)) continue;
    lost.push(`${kind} ${name}`);
  }
  return lost.sort();
}

/**
 * What the catalog about to be signed would roll back: a plugin or skill listed at a version **lower** than the signed references have (the live `index-v2.json`, and the
 * version the signed head points `stable` at). Deleting the newest release makes the run fall back to an older release that was signed once and is still on GitHub; that
 * is not a hostile byte but it is a downgrade nobody decided (the old version can be the vulnerable one). The only ways down are decisions in the repository: a yank of
 * the signed version (`marketplace-state.json`), or a human pin of the stable channel.
 *
 * @param input.signed - `signedShaIndex(...)` or null (object|null)
 * @param input.indexV2 - The final `index-v2.json` about to be signed (object)
 * @param input.isYanked - `(kind, name, version) => boolean` (function)
 * @param input.isPinned - `(kind, name, version) => boolean`: a person pinned the stable channel of it to **that version** in `marketplace-state.json` (function)
 * @returns `["plugin alpha 1.1.0 -> 1.0.0", ...]` (string[])
 */
export function rolledBackEntries({ signed, indexV2, isYanked = () => false, isPinned = () => false }) {
  const rolledBack = [];
  for (const [kind, list] of [["plugin", indexV2?.plugins], ["skill", indexV2?.skills]]) {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!isObject(entry) || typeof entry.name !== "string" || typeof entry.version !== "string") continue;
      const reference = signed?.[kind === "skill" ? "skills" : "plugins"]?.get(entry.name);
      // An order that cannot be proved (a version that is not semver) is not a proved rollback, and it never throws.
      if (!reference || (compareVersions(entry.version, reference.version) ?? 0) >= 0) continue;
      if (isYanked(kind, entry.name, reference.version) || isPinned(kind, entry.name, entry.version)) continue;
      rolledBack.push(`${kind} ${entry.name} ${reference.version} -> ${entry.version}`);
    }
  }
  return rolledBack.sort();
}

/**
 * Orders two versions as semver does (pre-releases before their release, build metadata ignored, numbers of any size), and **never throws**: the catalog holds
 * pre-releases and build versions that are valid (a skill's `metadata.version` accepts both, a community plugin's pre-release stays in the static catalog), and a
 * comparison that threw would stop every release for one bump of one version.
 *
 * @param left - Version (string)
 * @param right - Version (string)
 * @returns Negative when left is older, 0 when equal, positive when newer, or `null` when either is not a semver version (an order that cannot be proved) (number|null)
 */
export function compareVersions(left, right) {
  const [leftMatch, rightMatch] = [left, right].map((version) => (typeof version === "string" ? SEMVER.exec(version) : null));
  if (!leftMatch || !rightMatch) return null;
  for (let part = 1; part <= 3; part += 1) {
    const difference = BigInt(leftMatch[part]) - BigInt(rightMatch[part]);
    if (difference !== 0n) return difference < 0n ? -1 : 1;
  }
  const [leftPre, rightPre] = [leftMatch[4], rightMatch[4]];
  if (leftPre === undefined || rightPre === undefined) return (leftPre === undefined ? 0 : -1) - (rightPre === undefined ? 0 : -1);
  const [leftIds, rightIds] = [leftPre.split("."), rightPre.split(".")];
  for (let index = 0; index < Math.max(leftIds.length, rightIds.length); index += 1) {
    const [leftId, rightId] = [leftIds[index], rightIds[index]];
    if (leftId === undefined) return -1;
    if (rightId === undefined) return 1;
    const [leftNumeric, rightNumeric] = [/^\d+$/.test(leftId), /^\d+$/.test(rightId)];
    if (leftNumeric && rightNumeric) {
      const difference = BigInt(leftId) - BigInt(rightId);
      if (difference !== 0n) return difference < 0n ? -1 : 1;
    } else if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    else if (leftId !== rightId) return leftId < rightId ? -1 : 1;
  }
  return 0;
}
