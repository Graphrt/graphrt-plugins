/**
 * Pure planning for the GitHub side of a publish (publish-plugins.mjs runs the plans with gh): what to do with a
 * plugin or mirror release that may already exist, in which order the catalog assets are uploaded, and whether
 * the uploaded assets hold the bytes that were meant to be uploaded.
 *
 * Upload order of the catalog: icons and detail files first (every URL an index names resolves before the index
 * is live), then the index signatures (`index-v2.json.minisig`, `index.json.minisig`), then `index-v2.json` and
 * `index.json` together, then `SHA256SUMS` last. GitHub has no atomic multi-asset update, so a reader can still,
 * for a few seconds, see one index updated and the other not yet, an OLD index next to its NEW signature (it
 * fails verification: retry), or both indexes new while SHA256SUMS still lists the previous ones; readers that
 * check a signature or SHA256SUMS should fetch again on a mismatch. Signatures go first so that a new index is
 * never served with an old signature once the index upload has finished.
 */
import { basename } from "node:path";

const SHA256_DIGEST_PREFIX = "sha256:";

/**
 * Decides what to do with a release that should hold one asset.
 *
 * @param existingRelease - `gh release view --json assets` output, or null when there is no release (object|null)
 * @param assetName - The asset the release must hold (string)
 * @returns "create" (no release), "upload" (the release exists without the asset: a half-created release to
 *   resume) or "exists" (object)
 */
export function planReleaseAction(existingRelease, assetName) {
  if (!existingRelease) return "create";
  return existingRelease.assets.some((asset) => asset.name === assetName) ? "exists" : "upload";
}

/**
 * Decides what to do with a plugin release that should hold several assets (a native plugin's platform tarballs).
 *
 * @param existingRelease - `gh release view --json assets` output, or null when there is no release (object|null)
 * @param assetNames - The assets the release must hold (string[])
 * @returns `{action, missing}`: action as planReleaseAction ("create", "upload" when some assets are missing,
 *   "exists" when all are there); missing lists the absent asset names (object)
 */
export function planReleaseAssets(existingRelease, assetNames) {
  if (!existingRelease) return { action: "create", missing: [...assetNames] };
  const publishedNames = new Set(existingRelease.assets.map((asset) => asset.name));
  const missing = assetNames.filter((assetName) => !publishedNames.has(assetName));
  return { action: missing.length === 0 ? "exists" : "upload", missing };
}

/**
 * Finds the tarballs of a published plugin release: its one `<name>-<version>.tar.gz` or, for a native plugin,
 * its `<name>-<version>-<platform>.tar.gz` assets.
 *
 * @param existingRelease - `gh release view --json assets` output, or null (object|null)
 * @param tarballNames - `{single, primary, platforms}`: the name of the one tarball, of the primary platform tarball
 *   and of every platform tarball (object)
 * @returns The published tarball names (the single one, or the platform ones with the primary first), or null when
 *   the release has neither the single nor the primary tarball (string[]|null)
 */
export function findPublishedTarballs(existingRelease, { single, primary, platforms }) {
  const publishedNames = new Set((existingRelease?.assets ?? []).map((asset) => asset.name));
  if (publishedNames.has(single)) return [single];
  if (!publishedNames.has(primary)) return null;
  return [primary, ...platforms.filter((assetName) => assetName !== primary && publishedNames.has(assetName))];
}

/**
 * Orders the catalog upload into sequential batches (each batch is one `gh release upload`).
 *
 * @param catalogFiles - From writeCatalogFiles: `{indexPath, indexV2Path, sumsPath, signaturePaths?}` (object)
 * @param newAssetPaths - Icons and detail files the release does not have yet (string[])
 * @param batchSize - Largest number of new assets per batch (number, default 50)
 * @returns Paths per batch, in upload order (string[][])
 */
export function planCatalogUploadBatches(catalogFiles, newAssetPaths, batchSize = 50) {
  const batches = [];
  for (let start = 0; start < newAssetPaths.length; start += batchSize) batches.push(newAssetPaths.slice(start, start + batchSize));
  if (catalogFiles.signaturePaths?.length > 0) batches.push([...catalogFiles.signaturePaths]);
  batches.push([catalogFiles.indexV2Path, catalogFiles.indexPath]);
  batches.push([catalogFiles.sumsPath]);
  return batches;
}

/**
 * Compares uploaded assets with the files that were uploaded, using GitHub's `digest` (assets without one are
 * not checked).
 *
 * @param uploadedPaths - Local files that were uploaded (string[])
 * @param releaseAssets - `assets` of `gh release view --json assets` after the upload (object[])
 * @param sha256OfPath - Returns the sha256 of a local file (function)
 * @returns Mismatch messages; empty when every digest that GitHub reports matches (string[])
 */
export function findUploadedDigestMismatches(uploadedPaths, releaseAssets, sha256OfPath) {
  const assetsByName = new Map(releaseAssets.map((asset) => [asset.name, asset]));
  const mismatches = [];
  for (const uploadedPath of uploadedPaths) {
    const asset = assetsByName.get(basename(uploadedPath));
    if (!asset) {
      mismatches.push(`${basename(uploadedPath)}: missing from the release after the upload`);
      continue;
    }
    if (!asset.digest?.startsWith(SHA256_DIGEST_PREFIX)) continue;
    const expectedSha256 = sha256OfPath(uploadedPath);
    const uploadedSha256 = asset.digest.slice(SHA256_DIGEST_PREFIX.length);
    if (uploadedSha256 !== expectedSha256) mismatches.push(`${asset.name}: uploaded sha256 ${uploadedSha256}, expected ${expectedSha256}`);
  }
  return mismatches;
}

const NETWORK_ERROR_PATTERN = /timeout|connection reset|EOF|ECONNRESET|502|503|504/i;
const RELEASE_NOT_FOUND_PATTERN = /release not found/i;

/**
 * Whether a failed idempotent gh command is worth running again: a network failure, or "release not found" from
 * `gh release download`. The publish only downloads from releases it has just seen (`gh release view`), so that
 * answer is GitHub briefly failing to resolve an existing release (seen while a run downloaded every published
 * tarball right after creating a release), not a missing one. `gh release view` is not retried on it: there
 * "release not found" is the normal answer for a version that is not published yet.
 */
export function isRetryableGhFailure(ghArguments, stderr) {
  const errorText = String(stderr ?? "");
  if (NETWORK_ERROR_PATTERN.test(errorText)) return true;
  const isReleaseDownload = ghArguments[0] === "release" && ghArguments[1] === "download";
  return isReleaseDownload && RELEASE_NOT_FOUND_PATTERN.test(errorText);
}

/** Pause before retry number `attempt` (1-based) of a gh command: 2 s, then 4 s, ... */
export function ghRetryDelayMilliseconds(attempt) {
  return 2000 * 2 ** (attempt - 1);
}

/**
 * Reads a graphrt release tag (`v1.0.0`) as a version; pre-releases and other tags give null.
 *
 * @param tagName - Tag of a Graphrt/graphrt release (string)
 * @returns `MAJOR.MINOR.PATCH`, or null (string|null)
 *
 * @example
 * graphrtVersionFromTag("v0.6.5"); // "0.6.5"
 */
export function graphrtVersionFromTag(tagName) {
  const match = /^v?((0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))$/.exec(String(tagName ?? "").trim());
  return match ? match[1] : null;
}

/**
 * Splits plugins into those that may be released now and those held back because their manifest's
 * `min_graphrt_version` is newer than the newest graphrt release: a plugin that needs a graphrt nobody can install
 * yet would only fail for everyone (graphrt 0.6 refuses the field as unknown), so its new version waits and the
 * catalog keeps its previous release.
 *
 * @param manifests - Manifests of the plugins to release (object[])
 * @param releasedGraphrtVersion - Newest graphrt release, `MAJOR.MINOR.PATCH` (string)
 * @param compareVersions - `(left, right) => number`, shared/lib/operations.mjs compareGraphrtVersions (function)
 * @returns `{releasable: string[], held: [{name, needs, released}]}` (object)
 *
 * @example
 * planGraphrtHolds([{ name: "slack", min_graphrt_version: "1.0.0" }], "0.6.5", compareGraphrtVersions);
 * // { releasable: [], held: [{ name: "slack", needs: "1.0.0", released: "0.6.5" }] }
 */
export function planGraphrtHolds(manifests, releasedGraphrtVersion, compareVersions) {
  const releasable = [];
  const held = [];
  for (const manifest of manifests) {
    const needs = manifest.min_graphrt_version;
    if (needs && compareVersions(needs, releasedGraphrtVersion) > 0) held.push({ name: manifest.name, needs, released: releasedGraphrtVersion });
    else releasable.push(manifest.name);
  }
  return { releasable, held };
}

/**
 * Lists a plugin's released versions from this repo's tag refs, newest first.
 *
 * @param pluginName - Plugin directory name (string)
 * @param tagRefs - Refs such as `refs/tags/slack-v0.1.0` (string[])
 * @returns Versions, e.g. `["0.2.0", "0.1.0"]` (string[])
 */
export function listReleasedVersions(pluginName, tagRefs) {
  const prefix = `refs/tags/${pluginName}-v`;
  return tagRefs
    .filter((ref) => ref.startsWith(prefix))
    .map((ref) => ref.slice(prefix.length))
    .filter((version) => /^\d+\.\d+\.\d+$/.test(version))
    .sort((left, right) => {
      const [leftParts, rightParts] = [left, right].map((version) => version.split(".").map(Number));
      return rightParts[0] - leftParts[0] || rightParts[1] - leftParts[1] || rightParts[2] - leftParts[2];
    });
}
