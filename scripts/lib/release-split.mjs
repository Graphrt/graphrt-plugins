/**
 * The two files that carry a release between the jobs of `.github/workflows/release.yml` (docs/plans/release-job-separation.md):
 *
 * - `tested.json`, written by the job that runs plugin code (`verify`: tests, no credential): which plugins passed. It is read as data by the
 *   next job, which only takes names it knows from the repository and never runs anything the file says.
 * - `packed.json`, written by the job that packs (`build`: no credential, no plugin code is run, `npm ci` without scripts): the packed
 *   plugins with the sha256 of every tarball. The job that holds the key (`publish`) reads it, **recomputes the sha256 of every tarball**,
 *   compares them with the file and with the sha256 of `packed.json` itself that the build job passed as an output, and only then releases.
 *
 * Paths in `packed.json` are relative to the output directory and may not leave it.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, normalize, relative, resolve } from "node:path";
import { tarballNameFor } from "./plugin-package.mjs";

export const TESTED_FILE_NAME = "tested.json";
export const PACKED_FILE_NAME = "packed.json";
const SCHEMA = 1;
const SHA256 = /^[0-9a-f]{64}$/;

export const sha256OfFile = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

/** Writes `tested.json`: the plugins that were tested and the ones that passed, and the commit. */
export function writeTested(directory, { commit, tested, passing, skipped }) {
  const path = join(directory, TESTED_FILE_NAME);
  writeFileSync(path, `${JSON.stringify({ schema: SCHEMA, commit, tested, passing, skipped }, null, 2)}\n`);
  return path;
}

/**
 * Reads `tested.json` as data: the schema, the commit it is about and only plugin names from `knownNames` survive. Anything else is an error,
 * and so is a file that is missing (a release does not go on without its tests).
 *
 * @returns `{passing, skipped}` (object)
 */
export function readTested(path, { commit, knownNames }) {
  if (!existsSync(path)) throw new Error(`${path} is missing: the tests did not run or their result did not reach this job`);
  let parsed;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${path} is not JSON`);
  }
  if (parsed?.schema !== SCHEMA || parsed.commit !== commit) throw new Error(`${path} is not the result of the tests of ${commit}`);
  const known = new Set(knownNames);
  if (!Array.isArray(parsed.passing) || parsed.passing.some((name) => typeof name !== "string" || !known.has(name))) throw new Error(`${path} names a plugin that is not in this repository`);
  const skipped = (Array.isArray(parsed.skipped) ? parsed.skipped : []).filter((item) => item && known.has(item.name) && typeof item.reason === "string").map((item) => ({ name: item.name, reason: item.reason.slice(0, 200) }));
  return { passing: [...new Set(parsed.passing)], skipped };
}

function relativeInside(directory, path) {
  const absolute = isAbsolute(path) ? path : resolve(directory, path);
  const inside = relative(resolve(directory), absolute);
  if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) throw new Error(`a path of packed.json leaves the output directory: ${String(path).slice(0, 80)}`);
  return normalize(inside);
}

/**
 * Writes `packed.json` for the packed plugins (from `packPlugins`): everything the release needs of them, tarball paths relative to `directory`.
 *
 * @returns `{path, sha256}`: the file, and its own sha256 (what the job passes to the next as an output) (object)
 */
export function writePacked(directory, { commit, packedPlugins, skipped, derived = [] }) {
  const packed = packedPlugins.map((plugin) => ({
    ...plugin,
    tarballPath: relativeInside(directory, plugin.tarballPath),
    artifacts: plugin.artifacts.map((artifact) => ({ ...artifact, tarballPath: relativeInside(directory, artifact.tarballPath) })),
  }));
  const path = join(directory, PACKED_FILE_NAME);
  // Versions of third-party plugins published automatically (docs/plans/marketplace-auto-version-update.md): their tarballs are built here, in the
  // job without credentials, and the job that signs only receives them (verified by sha256), never building one.
  const derivedList = derived.map((item) => ({ ...item, tarballPath: relativeInside(directory, item.tarballPath) }));
  writeFileSync(path, `${JSON.stringify({ schema: SCHEMA, commit, skipped, packed, derived: derivedList }, null, 2)}\n`);
  return { path, sha256: sha256OfFile(path) };
}

/**
 * Reads `packed.json` in the job that holds the key and trusts none of it until it is checked: the sha256 of the file is the one the build
 * job passed, the commit is this one, every path stays in the directory, every tarball exists and has the sha256 and the size the file says,
 * and a plugin's top-level fields are those of its primary artifact.
 *
 * @param options.expectedSha256 - The sha256 of `packed.json` that the build job gave (string)
 * @param options.commit - The commit being released (string)
 * @param options.knownNames - The plugin names of this repository: a packed plugin must be one of them (string[])
 * @param options.knownCommunityNames - The names of `community-plugins.json`: a derived version must be of one of them (string[])
 * @returns `{packedPlugins, skipped}` with absolute tarball paths (object)
 * @throws Error - On the first thing that does not match
 */
export function readPacked(directory, { expectedSha256, commit, knownNames, knownCommunityNames = [] }) {
  const path = join(directory, PACKED_FILE_NAME);
  if (!SHA256.test(expectedSha256 ?? "")) throw new Error("the sha256 of packed.json was not given: the build job's output is missing");
  if (!existsSync(path)) throw new Error(`${path} is missing: the packed plugins did not reach this job`);
  if (sha256OfFile(path) !== expectedSha256) throw new Error("packed.json is not the file the build job described (its sha256 differs)");
  const parsed = JSON.parse(readFileSync(path, "utf8"));
  if (parsed?.schema !== SCHEMA || parsed.commit !== commit || !Array.isArray(parsed.packed)) throw new Error("packed.json is not the packed plugins of this commit");
  const known = new Set(knownNames);
  const packedPlugins = parsed.packed.map((plugin) => {
    if (typeof plugin?.name !== "string" || !known.has(plugin.name)) throw new Error(`packed.json names a plugin that is not in this repository: ${String(plugin?.name).slice(0, 60)}`);
    if (!Array.isArray(plugin.artifacts) || plugin.artifacts.length === 0) throw new Error(`${String(plugin.name).slice(0, 60)}: packed.json lists no tarball`);
    const artifacts = plugin.artifacts.map((artifact) => {
      const absolute = resolve(directory, relativeInside(directory, artifact.tarballPath));
      if (!existsSync(absolute)) throw new Error(`${artifact.tarballName}: the tarball is not in the artifact`);
      const bytes = readFileSync(absolute);
      if (!SHA256.test(artifact.sha256 ?? "") || createHash("sha256").update(bytes).digest("hex") !== artifact.sha256) throw new Error(`${artifact.tarballName}: its sha256 is not the one packed.json says`);
      if (artifact.sizeBytes !== bytes.length) throw new Error(`${artifact.tarballName}: its size is not the one packed.json says`);
      return { ...artifact, tarballPath: absolute };
    });
    const primary = artifacts.find((artifact) => artifact.tarballName === plugin.tarballName);
    if (!primary || primary.sha256 !== plugin.sha256) throw new Error(`${String(plugin.name).slice(0, 60)}: the top-level tarball is not one of its artifacts`);
    return { ...plugin, tarballPath: primary.tarballPath, artifacts };
  });
  const community = new Set(knownCommunityNames);
  const derived = new Map();
  for (const item of Array.isArray(parsed.derived) ? parsed.derived : []) {
    if (typeof item?.plugin !== "string" || !community.has(item.plugin) || typeof item.version !== "string" || item.tarballName !== tarballNameFor(item.plugin, item.version) || derived.has(`${item.plugin}@${item.version}`)) {
      throw new Error(`packed.json lists a derived version that is not valid: ${String(item?.plugin).slice(0, 60)}`);
    }
    const absolute = resolve(directory, relativeInside(directory, item.tarballPath));
    if (!existsSync(absolute)) throw new Error(`${item.tarballName}: the derived tarball is not in the artifact`);
    const bytes = readFileSync(absolute);
    if (!SHA256.test(item.sha256 ?? "") || createHash("sha256").update(bytes).digest("hex") !== item.sha256 || item.sizeBytes !== bytes.length) throw new Error(`${item.tarballName}: its sha256 or size is not the one packed.json says`);
    derived.set(`${item.plugin}@${item.version}`, { bytes, sha256: item.sha256, baseVersion: item.baseVersion });
  }
  return { packedPlugins, skipped: Array.isArray(parsed.skipped) ? parsed.skipped : [], derived };
}
