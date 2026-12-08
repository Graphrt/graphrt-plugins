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
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** A release the job would not list, and why. */
export class UntrustedReleaseError extends Error {}

/**
 * The shas the signed `index-v2.json` lists, per plugin and per skill: the tarball's, and for a plugin with a tarball per platform the platforms' too.
 * It never throws: what is not shaped like a catalog lists nothing.
 *
 * @param indexV2 - The parsed, signature-verified `index-v2.json` (object|null)
 * @param marketplaceShas - From `readMarketplaceSignedShas`: `name@version` to shas, for every version of the signed marketplace head (Map)
 * @returns `{plugins, skills, versions}`: Maps of name to `{version, shas: Set}` for the current versions, and of `kind:name@version` to the shas of every signed version (object)
 */
export function signedShaIndex(indexV2, marketplaceShas = new Map()) {
  const plugins = new Map();
  const skills = new Map();
  // Every version the signed marketplace head lists, besides the one version per plugin the static catalog lists (a beta, or an older stable).
  const versions = new Map([...marketplaceShas].map(([key, shas]) => [`plugin:${key}`, new Set([...shas].filter((sha) => SHA256.test(sha)))]));
  // Every plugin and skill the signed references list, whatever its version: what a catalog must not lose (`kind:name`).
  const names = new Set([...versions.keys()].map((key) => key.slice(0, key.lastIndexOf("@"))));
  const collect = (target, list, withPlatforms) => {
    for (const entry of Array.isArray(list) ? list : []) {
      if (!isObject(entry) || typeof entry.name !== "string" || typeof entry.version !== "string") continue;
      const shas = new Set();
      if (SHA256.test(entry.sha256 ?? "")) shas.add(entry.sha256);
      if (withPlatforms && isObject(entry.platforms)) for (const platform of Object.values(entry.platforms)) if (SHA256.test(platform?.sha256 ?? "")) shas.add(platform.sha256);
      target.set(entry.name, { version: entry.version, shas });
      const key = `${withPlatforms ? "plugin" : "skill"}:${entry.name}@${entry.version}`;
      versions.set(key, new Set([...(versions.get(key) ?? []), ...shas]));
      names.add(`${withPlatforms ? "plugin" : "skill"}:${entry.name}`);
    }
  };
  collect(plugins, indexV2?.plugins, true);
  collect(skills, indexV2?.skills, false);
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
  if (listed && artifacts.every(({ sha256 }) => listed.has(sha256))) return { ok: true, via: "signed" };
  const wording = isObject(local) ? "differs from this run's build and is not what the signed catalog lists" : "is not what the signed catalog lists";
  return { ok: false, why: `${kind} ${name} ${version}: the existing GitHub release ${wording} (its tarball was not made by this run and was never signed)` };
}

/** The last version the signed catalog lists for a plugin or a skill, `{version, shas}`, or null. */
export function signedVersionOf(signed, kind, name) {
  return signed?.[kind === "skill" ? "skills" : "plugins"]?.get(name) ?? null;
}

/**
 * The refused plugins and skills that the signed references list but the catalog about to be signed would lose. A refusal of something that was never signed
 * only keeps it out (nothing is lost); a refusal of something signed, with no verified version to keep it at, would make the catalog drop an entry that is in
 * the live signed catalog, and a catalog is never signed or uploaded like that (whoever can replace one release asset could pull a plugin out of the catalog).
 *
 * @param input.refusals - `[{kind, name, version}]` the guard refused (object[])
 * @param input.listed - `kind:name` of every plugin and skill the catalog will list (Set<string>)
 * @param input.signed - `signedShaIndex(...)` or null (object|null)
 * @returns `["plugin alpha", ...]` (string[])
 */
export function droppedSignedEntries({ refusals, listed, signed }) {
  const dropped = new Set();
  for (const { kind, name } of refusals) {
    const key = `${kind}:${name}`;
    if (signed?.names?.has(key) && !listed.has(key)) dropped.add(`${kind} ${name}`);
  }
  return [...dropped];
}
