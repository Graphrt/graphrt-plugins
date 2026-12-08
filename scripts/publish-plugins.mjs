/**
 * Publishes plugin releases and refreshes the `catalog` release.
 *
 * Usage: node scripts/publish-plugins.mjs [plugin-name...] [--target <git ref>] [--out <dir>] [--dry-run] [--catalog-only | --skills-only]
 *   plugin-name  plugins to consider (default: all)
 *   --target     commit new release tags point at (default: HEAD); plugin files must
 *                be identical between this commit and the working tree
 *   --out        working directory for tarballs and catalog files (default: dist)
 *   --dry-run    pack, test and verify, print what would be published, change nothing
 *   --catalog-only  skip testing, packing and plugin releases: rebuild `index.json`,
 *                `index-v2.json`, the detail files and `SHA256SUMS` from the already-published
 *                tarballs (their own manifests and READMEs) and upload them with any new icons and
 *                detail files. Refuses when a plugin in the live catalog would be dropped or change
 *                version, sha256, size or URL. Use it after changing the catalog format, a status or
 *                an icon; combine with --dry-run to only write the files.
 *   --skills-only  treat plugins as --catalog-only does (no plugin is tested, packed or released, and the same
 *                refusal applies), but release the agent skills that have no release yet. The release workflow
 *                uses it for a pushed `skill-<name>-v<version>` tag.
 *   --test-only  only run the plugins' tests and write `<out>/tested.json` (release.yml job `verify`: no credential)
 *   --pack-only --tested <tested.json>  pack and verify the plugins that passed, write `<out>/packed.json` and print its
 *                sha256 (job `build`: no credential, no plugin code is run)
 *   --from-packed <dir> --packed-sha256 <sha256>  release the tarballs of `<dir>/packed.json` after recomputing their
 *                sha256; no test, no pack, no plugin code (job `publish`, the one with the signing key).
 *                See docs/plans/release-job-separation.md.
 *
 * Steps: check generated files are in sync, run each plugin's tests (failing plugins
 * are skipped), pack and verify tarballs, create every missing `<name>-v<version>`
 * release (a pre-release only for a version with a suffix such as `-beta.1`; every other version is a normal release), then rebuild the catalog from the assets that are
 * actually published and upload it to the `catalog` release: first the plugin icons
 * (`<plugin>/icon.svg`, as content-addressed `icon-<plugin>-<hash>.svg`) and the v2 detail
 * files (`plugin-<name>-<version>.json`, immutable: a published one with other bytes makes
 * the publish fail) that are not there yet, then `index.json`, `index-v2.json` and
 * `SHA256SUMS`. Old icons and detail files are kept so older catalogs' URLs still resolve.
 * Existing plugin releases are never modified: bump the version to ship a change.
 *
 * A native plugin (lib/native-platforms.mjs) is released with one `<name>-<version>-<platform>.tar.gz` per
 * platform; every one of them is verified and uploaded, its catalog entry lists them in `platforms` and its
 * top-level tarball fields describe the linux-x64 one. A release missing some of them is resumed with the rest.
 *
 * Community plugins (community-plugins.json, see docs/community-plugins.md) are added to every catalog: each
 * entry's tarball is taken from its mirror release `community-<name>-v<version>` in this repo or, when there is
 * none yet (not with --catalog-only), downloaded from the developer's GitHub release, checked against the
 * reviewed sha256, re-packed canonically by our own tar writer, given the same checks as official tarballs, and
 * that repack is mirrored there (the catalog `sha256` is the repack's). An entry that fails is skipped (listed
 * under `skipped` with its reason); it never fails the official publish.
 *
 * Agent skills (`skills/<name>/SKILL.md`, see docs/skills.md) are released on every run that is not
 * --catalog-only: each skill version without a release gets `skill-<name>-v<version>` with the archive
 * `skill-<name>-<version>.tar.gz` (text only; packing runs nothing), and `index-v2.json` lists the published
 * skills as `skills`, described from the published archives (`index.json`, for older apps, is unchanged). A
 * skill that fails its checks is skipped (listed under `skipped` with `kind: "skill"`); it never fails the plugin
 * publish. --catalog-only lists the skills already published and refuses when one in the live catalog would be
 * dropped or changed.
 *
 * Needs an authenticated `gh` (GH_TOKEN in CI). Set GRAPHRT_BIN to also check each official
 * tarball with `graphrt plugin install` into a temporary directory; community tarballs get that check only
 * with GRAPHRT_CHECK_COMMUNITY=1 as well (it may run their code: VM or container only). Plugin tests and
 * graphrt run with an isolated environment (no GH_TOKEN, a temporary HOME).
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { REPO_ROOT, findSharedPlugins } from "./plugins.mjs";
import { DETAIL_STAGING_DIRECTORY_NAME, ICON_STAGING_DIRECTORY_NAME, PRERELEASES_FILE_NAME, packPlugins, writeCatalogFiles } from "./pack-plugins.mjs";
import { verifyTarball } from "./verify-plugins.mjs";
import {
  CATALOG_TAG, COMMUNITY_SOURCE, MANIFEST_FILE_NAME, NATIVE_PLATFORMS, PRIMARY_NATIVE_PLATFORM, RELEASE_REPOSITORY, buildCatalogEntry,
  describeTarballBytes, findCatalogRegressions, listPluginNames, parseTarballName, releaseAssetUrl, releaseTagFor, sha256Hex, tarballNameFor,
} from "./lib/plugin-package.mjs";
import { CATALOG_V2_INDEX_NAME, MAX_RELEASE_ASSETS, RELEASE_ASSETS_WARNING_COUNT, detailConflictError, planDetailUploads } from "./lib/catalog-v2.mjs";
import { renderReleaseNotes } from "./lib/release-notes.mjs";
import { acceptedPublicKeyPaths, signCatalogIndexes, verifyFileSignature } from "./lib/catalog-signing.mjs";
import { createExistingReleaseGuard } from "./lib/existing-releases.mjs";
import { signedShaIndex } from "./lib/signed-catalog.mjs";
import { readMarketplaceSignedShasSync } from "./lib/marketplace-signed-shas.mjs";
import { isPrereleaseVersion, writeMarketplaceFiles } from "./lib/marketplace.mjs";
import { buildDerivedTarballs } from "./lib/auto-update-build.mjs";
import { prepareAutoUpdates } from "./lib/auto-update-release.mjs";
import { readMarketplaceState, withholdMalwareFromCommunity, withholdYankedFromStaticCatalog } from "./lib/marketplace-state.mjs";
import { DEFAULT_MARKETPLACE_BUCKET, MARKETPLACE_BUCKET_VARIABLE, createS3Store, createSubmissionMirror, readSubmissionUpload } from "./lib/marketplace-publish.mjs";
import {
  findPublishedTarballs,
  findUploadedDigestMismatches,
  ghRetryDelayMilliseconds,
  graphrtVersionFromTag,
  isRetryableGhFailure,
  listReleasedVersions,
  planCatalogUploadBatches,
  planGraphrtHolds,
  planReleaseAction,
  planReleaseAssets,
} from "./lib/release-plan.mjs";
import { compareGraphrtVersions } from "../shared/lib/operations.mjs";
import { listRepoDirectoryNames, readCommunityPlugins } from "./lib/community-plugins.mjs";
import { downloadHttpsBytes, ingestCommunityPlugins, selectCommunityGraphrtBinary, submissionTarballUrl } from "./lib/community-ingest.mjs";
import { runTestSuite } from "./lib/plugin-test-runner.mjs";
import { readPacked, readTested, writePacked, writeTested } from "./lib/release-split.mjs";
import { findSkillCatalogRegressions, listSkillNames } from "./lib/skill-package.mjs";
import { releaseSkills } from "./lib/skill-release.mjs";

function parsePublishArguments(argumentList) {
  const options = { pluginNames: [], target: "HEAD", outputDirectory: resolve(REPO_ROOT, "dist"), dryRun: false, catalogOnly: false, skillsOnly: false, testOnly: false, packOnly: false, testedPath: null, fromPacked: null, packedSha256: null };
  const knownPlugins = listPluginNames();
  for (let index = 0; index < argumentList.length; index += 1) {
    const argument = argumentList[index];
    if (argument === "--dry-run") options.dryRun = true;
    else if (argument === "--catalog-only") options.catalogOnly = true;
    else if (argument === "--skills-only") options.skillsOnly = true;
    else if (argument === "--test-only") options.testOnly = true;
    else if (argument === "--pack-only") options.packOnly = true;
    else if (argument === "--tested") options.testedPath = resolve(argumentList[++index] ?? "");
    else if (argument === "--from-packed") options.fromPacked = resolve(argumentList[++index] ?? "");
    else if (argument === "--packed-sha256") options.packedSha256 = argumentList[++index];
    else if (argument === "--target") options.target = argumentList[++index];
    else if (argument === "--out") options.outputDirectory = resolve(argumentList[++index] ?? "");
    else if (knownPlugins.includes(argument)) options.pluginNames.push(argument);
    else throw new Error(`unknown argument \`${argument}\``);
  }
  if (options.catalogOnly && options.skillsOnly) throw new Error("--catalog-only and --skills-only cannot be combined");
  if (options.skillsOnly && options.pluginNames.length > 0) throw new Error("--skills-only releases no plugins; do not also name plugins");
  const splitModes = [options.testOnly, options.packOnly, options.fromPacked !== null].filter(Boolean).length;
  if (splitModes > 1) throw new Error("--test-only, --pack-only and --from-packed are separate jobs of the release; use one");
  if (splitModes > 0 && (options.catalogOnly || options.skillsOnly)) throw new Error("--test-only, --pack-only and --from-packed release plugins; they do not combine with --catalog-only or --skills-only");
  if (options.packOnly && !options.testedPath) throw new Error("--pack-only needs --tested <tested.json>: it packs only what passed the tests");
  if (options.testedPath && !options.packOnly) throw new Error("--tested goes with --pack-only");
  if (options.fromPacked && !options.packedSha256) throw new Error("--from-packed needs --packed-sha256 <sha256 of packed.json>");
  if (options.packedSha256 && !options.fromPacked) throw new Error("--packed-sha256 goes with --from-packed");
  if (options.pluginNames.length === 0) options.pluginNames = knownPlugins;
  return options;
}

function runCommand(command, commandArguments, { allowFailure = false, cwd = REPO_ROOT } = {}) {
  const result = spawnSync(command, commandArguments, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${commandArguments.join(" ")} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

const GH_READ_ATTEMPTS = 3;

/** Blocks for `milliseconds` (the publish runs its gh commands synchronously). */
function sleepSync(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/**
 * Runs an idempotent gh command (view, download, upload --clobber), retrying
 * transient failures after a pause (see isRetryableGhFailure). Release creation
 * is not retried: it is not idempotent.
 */
function runGhIdempotent(ghArguments, { allowFailure = false } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    const result = runCommand("gh", ghArguments, { allowFailure: true });
    if (result.status !== 0 && attempt < GH_READ_ATTEMPTS && isRetryableGhFailure(ghArguments, result.stderr)) {
      console.error(`gh ${ghArguments[0]} ${ghArguments[1]} ${ghArguments[2]}: ${result.stderr.trim()}; retrying (${attempt}/${GH_READ_ATTEMPTS - 1})`);
      sleepSync(ghRetryDelayMilliseconds(attempt));
      continue;
    }
    if (result.status !== 0 && !allowFailure) throw new Error(`gh ${ghArguments.slice(0, 3).join(" ")} failed: ${result.stderr.trim()}`);
    return result;
  }
}

/** Runs each plugin's tests (and the shared tests for shared-based plugins); returns the names that pass. */
function selectPassingPlugins(pluginNames) {
  runCommand(process.execPath, [join(REPO_ROOT, "scripts", "sync-shared.mjs"), "--check"]);
  const sharedTestsPass = runTestSuite(join(REPO_ROOT, "shared"));
  const sharedPluginNames = new Set(findSharedPlugins().map((directory) => directory.slice(REPO_ROOT.length + 1)));
  const skipped = [];
  const passing = pluginNames.filter((pluginName) => {
    console.error(`\n== testing ${pluginName}`);
    const passes = runTestSuite(join(REPO_ROOT, pluginName)) && (sharedTestsPass || !sharedPluginNames.has(pluginName));
    if (!passes) skipped.push({ name: pluginName, reason: "tests failed" });
    return passes;
  });
  return { passing, skipped };
}

/** Refuses when a repository path (a plugin directory, `skills/<name>`) has uncommitted changes or differs from the target commit. */
function assertPluginMatchesTarget(pluginName, targetCommit) {
  const diff = runCommand("git", ["status", "--porcelain", "--", pluginName]).stdout.trim();
  if (diff) throw new Error(`${pluginName}: uncommitted changes:\n${diff}`);
  const targetDiff = runCommand("git", ["diff", "--quiet", targetCommit, "HEAD", "--", pluginName], { allowFailure: true });
  if (targetDiff.status !== 0) throw new Error(`${pluginName}: files differ between --target ${targetCommit} and HEAD`);
}

function viewRelease(releaseTag) {
  const result = runGhIdempotent(["release", "view", releaseTag, "-R", RELEASE_REPOSITORY, "--json", "tagName,assets,isDraft"], { allowFailure: true });
  if (result.status !== 0) {
    if (/release not found/i.test(result.stderr)) return null;
    throw new Error(`gh release view ${releaseTag} failed: ${result.stderr.trim()}`);
  }
  return JSON.parse(result.stdout);
}

/** Downloads one asset of a release of this repo into `<out>/published/<tag>/` and returns its bytes. */
function downloadReleaseAsset(releaseTag, assetName, outputDirectory) {
  const downloadDirectory = join(outputDirectory, "published", releaseTag);
  mkdirSync(downloadDirectory, { recursive: true });
  runGhIdempotent(["release", "download", releaseTag, "-R", RELEASE_REPOSITORY, "-p", assetName, "-D", downloadDirectory, "--clobber"]);
  return readFileSync(join(downloadDirectory, assetName));
}

/** Downloads a published tarball and describes it from its own bytes, manifest and README. */
function describePublishedTarball(releaseTag, tarballName, outputDirectory) {
  const tarballBytes = downloadReleaseAsset(releaseTag, tarballName, outputDirectory);
  try {
    return describeTarballBytes(tarballName, tarballBytes);
  } catch (error) {
    throw new Error(`${releaseTag}: published ${error.message}`);
  }
}

/**
 * Downloads every published tarball of a plugin release (one, or a native plugin's platform tarballs) and
 * describes the release from them: the first tarball (the single or the primary platform one) gives the manifest,
 * README and top-level sha256, and `artifacts` lists them all.
 *
 * @throws Error - When a tarball name or its manifest does not belong to the release
 */
function describePublishedRelease(releaseTag, tarballNames, outputDirectory) {
  const described = tarballNames.map((tarballName) => describePublishedTarball(releaseTag, tarballName, outputDirectory));
  const [primary] = described;
  const artifacts = described.map(({ tarballName, sha256, sizeBytes, manifest }) => {
    const parsedName = parseTarballName(tarballName, primary.manifest.name, primary.manifest.version);
    if (!parsedName || releaseTagFor(manifest.name, manifest.version) !== releaseTag) {
      throw new Error(`${releaseTag}: published ${tarballName} holds ${manifest.name} ${manifest.version}`);
    }
    return { platform: parsedName.platform, tarballName, sha256, sizeBytes };
  });
  return { ...primary, artifacts };
}

/** What the signed marketplace head and its statements list: `name@version` to shas; it throws when it cannot be read or does not verify. */
function readSignedMarketplaceShas(workDirectory) {
  return readMarketplaceSignedShasSync({ baseUrl: process.env.GRAPHRT_MARKETPLACE_BASE_URL, workDirectory: join(workDirectory, "marketplace") });
}

/** Whether any plugin release tag exists on GitHub: a catalog release that is missing while they do is a deleted one, not a first run. */
function anyPluginReleaseTag() {
  const refs = runGhIdempotent(["api", `repos/${RELEASE_REPOSITORY}/git/matching-refs/tags/`, "--paginate", "--jq", ".[].ref"]).stdout.split("\n").filter(Boolean);
  return refs.some((ref) => /-v\d/.test(ref));
}

/**
 * The reference when there is no `catalog` release. A missing release is not "no reference": anyone with Contents write can delete it, and a run that then
 * trusted nothing would refuse every release and sign an empty catalog. The signed marketplace head and statements are the reference then. Only a repository
 * with no plugin release at all and no marketplace yet is a first run (null: nothing exists that could be compared with). Anything else that cannot be read stops the run.
 */
function loadSignedReferenceWithoutCatalog(outputDirectory) {
  const workDirectory = mkdtempSync(join(tmpdir(), "graphrt-signed-catalog-"));
  let marketplaceShas = null;
  try {
    marketplaceShas = readSignedMarketplaceShas(workDirectory);
  } catch (error) {
    if (anyPluginReleaseTag()) throw new Error(`the ${CATALOG_TAG} release is missing and so is a readable signed marketplace head (${String(error.message).slice(0, 200)}); plugin releases exist, so this is not a first run, and nothing is listed from an existing release without a signed reference`);
    return null;
  }
  if (marketplaceShas.assets.size === 0 && !anyPluginReleaseTag()) return null;
  console.error(`warning: the ${CATALOG_TAG} release is missing; the signed marketplace head is the reference for existing releases in this run`);
  return signedShaIndex(null, marketplaceShas);
}

/**
 * The signed catalog as it is live: its `index-v2.json` read from the catalog release and **verified with the committed public keys** (the catalog release can be
 * written to as well, so its content alone proves nothing). Null when there is no catalog release yet. It throws when it cannot be read or does not verify, and
 * the run stops: without it an existing release cannot be told from a forged one.
 */
function loadSignedCatalog(outputDirectory) {
  if (!viewRelease(CATALOG_TAG)) return loadSignedReferenceWithoutCatalog(outputDirectory);
  // Outside the output directory: the files of a run stay what they were before this check.
  const downloadDirectory = mkdtempSync(join(tmpdir(), "graphrt-signed-catalog-"));
  for (const assetName of [CATALOG_V2_INDEX_NAME, `${CATALOG_V2_INDEX_NAME}.minisig`]) {
    runGhIdempotent(["release", "download", CATALOG_TAG, "-R", RELEASE_REPOSITORY, "-p", assetName, "-D", downloadDirectory, "--clobber"]);
  }
  const indexPath = join(downloadDirectory, CATALOG_V2_INDEX_NAME);
  try {
    verifyFileSignature(indexPath, { publicKeyPath: acceptedPublicKeyPaths() });
  } catch (error) {
    throw new Error(`the live ${CATALOG_V2_INDEX_NAME} does not verify with the committed public keys (${String(error.message).slice(0, 200)}); a release that already exists is not listed without a signed catalog to compare it with`);
  }
  // The static catalog lists one version per plugin and no beta: the signed marketplace head and its statements list every version, and are the other reference.
  const marketplaceShas = readSignedMarketplaceShas(downloadDirectory);
  return signedShaIndex(JSON.parse(readFileSync(indexPath, "utf8")), marketplaceShas);
}

/** The guard in front of every read of an existing GitHub release (F1): a release is listed only when it is this run's build or already in the signed catalog. */
let existingReleaseGuard = null;
function releaseGuard(outputDirectory) {
  existingReleaseGuard ??= createExistingReleaseGuard({ loadSigned: () => loadSignedCatalog(outputDirectory) });
  return existingReleaseGuard;
}

/** What an existing plugin release holds, as the guard wants to see it: `{tarballName, sha256}` per tarball. */
const artifactsOf = (described) => described.artifacts.map(({ tarballName, sha256 }) => ({ tarballName, sha256 }));

/**
 * The existing release of a plugin version, described and checked by the guard; when the guard refuses it, the plugin stays at its last signed version
 * (listed from that release, if it still holds the signed bytes). Null when there is nothing legitimate to list.
 *
 * @param local - `{tarballName: sha256}` of this run's build of the same version, or null (object|null)
 */
function listExistingPluginRelease(pluginName, version, tarballNames, outputDirectory, local) {
  const guard = releaseGuard(outputDirectory);
  const described = describePublishedRelease(releaseTagFor(pluginName, version), tarballNames, outputDirectory);
  if (guard.check({ kind: "plugin", name: pluginName, version, artifacts: artifactsOf(described), local }).ok) return described;
  return guard.fallback({
    kind: "plugin", name: pluginName, refusedVersion: version,
    describe: (signedVersion) => {
      const names = findPublishedTarballs(viewRelease(releaseTagFor(pluginName, signedVersion)), pluginTarballNames(pluginName, signedVersion));
      return names ? describePublishedRelease(releaseTagFor(pluginName, signedVersion), names, outputDirectory) : null;
    },
  });
}

/** Names of the tarballs a plugin version can have: the single one, the primary platform one and every platform one. */
function pluginTarballNames(pluginName, version) {
  return {
    single: tarballNameFor(pluginName, version),
    primary: tarballNameFor(pluginName, version, PRIMARY_NATIVE_PLATFORM),
    platforms: NATIVE_PLATFORMS.map((platform) => tarballNameFor(pluginName, version, platform)),
  };
}

function createPluginRelease(packed, targetCommit, outputDirectory) {
  const notesPath = join(outputDirectory, `${packed.tag}.notes.md`);
  writeFileSync(notesPath, renderReleaseNotes(packed));
  const tarballPaths = packed.artifacts.map((artifact) => artifact.tarballPath);
  const releaseArguments = ["release", "create", packed.tag, ...tarballPaths, "-R", RELEASE_REPOSITORY, "--target", targetCommit,
    "--title", `${packed.name} ${packed.version}`, "--notes-file", notesPath, "--latest=false"];
  if (isPrereleaseVersion(packed.version)) releaseArguments.push("--prerelease");
  runCommand("gh", releaseArguments);
}

/**
 * Uploads the one asset of a release that exists without it. No `--clobber`: if the asset appeared meanwhile,
 * gh refuses and the publish stops instead of replacing it.
 */
function uploadMissingAsset(releaseTag, assetPath) {
  runCommand("gh", ["release", "upload", releaseTag, assetPath, "-R", RELEASE_REPOSITORY]);
}

/** Publishes missing releases and returns `{tarballName, sha256, artifacts, catalogEntry}` for every published plugin. */
function publishPluginReleases(packedPlugins, { targetCommit, outputDirectory, dryRun }) {
  const released = [];
  for (const packed of packedPlugins) {
    const { action: releaseAction, missing } = planReleaseAssets(viewRelease(packed.tag), packed.artifacts.map((artifact) => artifact.tarballName));
    if (releaseAction === "upload") {
      // A half-created release (the create or an upload failed after the tag): resume it with the missing assets.
      for (const artifact of packed.artifacts.filter((candidate) => missing.includes(candidate.tarballName))) {
        console.error(`${packed.tag}: release exists without ${artifact.tarballName}; ${dryRun ? "would upload" : "uploading"} it (${artifact.sha256})`);
        if (!dryRun) uploadMissingAsset(packed.tag, artifact.tarballPath);
      }
      released.push({ ...packed, catalogEntry: buildCatalogEntry(packed.manifest, packed) });
      continue;
    }
    if (releaseAction === "exists") {
      const published = listExistingPluginRelease(packed.name, packed.version, packed.artifacts.map((artifact) => artifact.tarballName), outputDirectory, Object.fromEntries(packed.artifacts.map((artifact) => [artifact.tarballName, artifact.sha256])));
      if (!published) continue;
      const status = published.manifest.version !== packed.version ? "refused: the catalog stays at the signed version" : published.sha256 === packed.sha256 ? "unchanged" : "differs from the local build (bump the version to ship changes)";
      console.error(`${packed.tag}: already published, ${status}`);
      released.push({ ...published, catalogEntry: buildCatalogEntry(published.manifest, published) });
      continue;
    }
    console.error(`${packed.tag}: ${dryRun ? "would create" : "creating"} release (${packed.sha256})`);
    if (!dryRun) createPluginRelease(packed, targetCommit, outputDirectory);
    released.push({ ...packed, catalogEntry: buildCatalogEntry(packed.manifest, packed) });
  }
  return released;
}

/**
 * Adds already-published releases of plugins that were not packed this run (skipped or held ones). A plugin whose
 * repo version has no release yet keeps its newest published release, so holding a new version back never drops
 * the plugin from the catalog.
 */
function collectOtherPublishedPlugins(packedNames, outputDirectory) {
  const released = [];
  for (const pluginName of listPluginNames().filter((name) => !packedNames.has(name))) {
    const version = JSON.parse(readFileSync(join(REPO_ROOT, pluginName, MANIFEST_FILE_NAME), "utf8")).version;
    const publishedRelease = findPublishedVersion(pluginName, version);
    if (!publishedRelease) continue;
    const { version: publishedVersion, tarballNames } = publishedRelease;
    if (publishedVersion !== version) console.error(`${pluginName}: ${version} is not released; the catalog keeps ${publishedVersion}`);
    const published = listExistingPluginRelease(pluginName, publishedVersion, tarballNames, outputDirectory, null);
    if (!published) continue;
    released.push({ ...published, catalogEntry: buildCatalogEntry(published.manifest, published) });
  }
  return released;
}

/**
 * The repo version when it is released, else the newest released version of the plugin, else null, with the
 * names of its published tarballs (see findPublishedTarballs).
 *
 * @returns `{version, tarballNames}` or null (object|null)
 */
function findPublishedVersion(pluginName, repoVersion) {
  const findTarballs = (version) => {
    const releaseTag = releaseTagFor(pluginName, version);
    const existingRelease = viewRelease(releaseTag);
    const tarballNames = findPublishedTarballs(existingRelease, pluginTarballNames(pluginName, version));
    if (existingRelease && !tarballNames) console.error(`${releaseTag}: release exists without its tarball; a publish of ${pluginName} resumes it`);
    return tarballNames ? { version, tarballNames } : null;
  };
  const repoRelease = findTarballs(repoVersion);
  if (repoRelease) return repoRelease;
  const tagRefs = runGhIdempotent(["api", `repos/${RELEASE_REPOSITORY}/git/matching-refs/tags/${pluginName}-v`, "--jq", ".[].ref"]).stdout.split("\n").filter(Boolean);
  for (const version of listReleasedVersions(pluginName, tagRefs).filter((candidate) => candidate !== repoVersion)) {
    const olderRelease = findTarballs(version);
    if (olderRelease) return olderRelease;
  }
  return null;
}

/**
 * Moves pre-release versions (`1.3.0-beta.1`) of official plugins out of the static catalog: each one goes to the
 * marketplace's beta channel only, and the static indexes keep the plugin's newest stable release (or drop the
 * plugin when it has none yet). Clients of index.json / index-v2.json never get a beta without opting in.
 *
 * @returns `{stable, prereleases}` (object)
 */
function splitPrereleases(released, outputDirectory) {
  const stable = [];
  const prereleases = [];
  for (const releasedPlugin of released) {
    const { catalogEntry } = releasedPlugin;
    if (!catalogEntry.version.includes("-") || catalogEntry.source === COMMUNITY_SOURCE) {
      stable.push(releasedPlugin);
      continue;
    }
    prereleases.push(releasedPlugin);
    const stableRelease = findPublishedStableVersion(catalogEntry.name);
    if (!stableRelease) {
      console.error(`${catalogEntry.name}: ${catalogEntry.version} is a pre-release; it goes to the marketplace's beta channel only (no stable release for the static catalog yet)`);
      continue;
    }
    console.error(`${catalogEntry.name}: ${catalogEntry.version} is a pre-release (marketplace beta channel); the static catalog keeps ${stableRelease.version}`);
    const published = listExistingPluginRelease(catalogEntry.name, stableRelease.version, stableRelease.tarballNames, outputDirectory, null);
    if (!published) continue;
    stable.push({ ...published, catalogEntry: buildCatalogEntry(published.manifest, published) });
  }
  return { stable, prereleases };
}

/** The newest published `MAJOR.MINOR.PATCH` release of a plugin with its tarball names, or null. */
function findPublishedStableVersion(pluginName) {
  const tagRefs = runGhIdempotent(["api", `repos/${RELEASE_REPOSITORY}/git/matching-refs/tags/${pluginName}-v`, "--jq", ".[].ref"]).stdout.split("\n").filter(Boolean);
  for (const version of listReleasedVersions(pluginName, tagRefs)) {
    const tarballNames = findPublishedTarballs(viewRelease(releaseTagFor(pluginName, version)), pluginTarballNames(pluginName, version));
    if (tarballNames) return { version, tarballNames };
  }
  return null;
}

const ASSET_UPLOAD_BATCH_SIZE = 50;
const SHA256_DIGEST_PREFIX = "sha256:";
// index.json, index-v2.json, their two .minisig signatures and SHA256SUMS.
const CATALOG_INDEX_FILE_COUNT = 5;

/**
 * Lists the staged icons and detail files the `catalog` release does not have yet. Icon asset names are
 * content-addressed, so a published name holds the same bytes. Detail files are immutable: a published one
 * must hold exactly the rebuilt bytes, else this refuses.
 *
 * @returns `{catalogRelease, newAssetPaths, newIconPaths, newDetailPaths}` (object; catalogRelease is null when there is none yet)
 * @throws Error - When a published detail file differs from the rebuilt one
 */
function planCatalogUpload({ iconPaths, detailFiles }, outputDirectory) {
  const catalogRelease = viewRelease(CATALOG_TAG);
  const publishedAssets = catalogRelease?.assets ?? [];
  const publishedNames = new Set(publishedAssets.map((asset) => asset.name));
  const newIconPaths = iconPaths.filter((iconPath) => !publishedNames.has(basename(iconPath)));
  const stagedNames = new Set(detailFiles.map((detailFile) => detailFile.assetName));
  const publishedDetails = publishedAssets.filter((asset) => stagedNames.has(asset.name));
  const { newDetails, conflicts } = planDetailUploads(detailFiles, readPublishedSha256ByName(publishedDetails, outputDirectory));
  if (conflicts.length > 0) throw detailConflictError(conflicts);
  const newDetailPaths = newDetails.map((detailFile) => detailFile.stagedPath);
  warnAboutAssetCount(publishedAssets.length + newIconPaths.length + newDetailPaths.length + (catalogRelease ? 0 : CATALOG_INDEX_FILE_COUNT));
  return { catalogRelease, newAssetPaths: [...newIconPaths, ...newDetailPaths], newIconPaths, newDetailPaths };
}

/** sha256 of each published asset: from GitHub's `digest` when it has one, else by downloading the asset. */
function readPublishedSha256ByName(publishedAssets, outputDirectory) {
  const sha256ByName = new Map();
  const undigestedNames = [];
  for (const asset of publishedAssets) {
    if (asset.digest?.startsWith(SHA256_DIGEST_PREFIX)) sha256ByName.set(asset.name, asset.digest.slice(SHA256_DIGEST_PREFIX.length));
    else undigestedNames.push(asset.name);
  }
  if (undigestedNames.length === 0) return sha256ByName;
  const downloadDirectory = join(outputDirectory, "published", CATALOG_TAG, "details");
  mkdirSync(downloadDirectory, { recursive: true });
  for (const assetName of undigestedNames) {
    runGhIdempotent(["release", "download", CATALOG_TAG, "-R", RELEASE_REPOSITORY, "-p", assetName, "-D", downloadDirectory, "--clobber"]);
    sha256ByName.set(assetName, sha256Hex(readFileSync(join(downloadDirectory, assetName))));
  }
  return sha256ByName;
}

/** Refuses an upload that would exceed GitHub's per-release asset limit, and warns as it gets close. */
function warnAboutAssetCount(assetCountAfterUpload) {
  if (assetCountAfterUpload > MAX_RELEASE_ASSETS) {
    throw new Error(`the ${CATALOG_TAG} release would hold ${assetCountAfterUpload} assets (GitHub allows ${MAX_RELEASE_ASSETS}); prune icons and detail files no index references first`);
  }
  if (assetCountAfterUpload >= RELEASE_ASSETS_WARNING_COUNT) {
    console.error(`warning: the ${CATALOG_TAG} release will hold ${assetCountAfterUpload} of ${MAX_RELEASE_ASSETS} assets; prune icons and detail files no index references`);
  }
}

/**
 * Uploads new icons and detail files first (so every `icon_url` and `detail_url` resolves once an index is
 * live), then the index signatures, then index-v2.json and index.json together, then SHA256SUMS last (planCatalogUploadBatches), and checks
 * the release digests afterwards. GitHub cannot replace several assets atomically: for a few seconds a reader
 * may see one index updated and not the other, or new indexes with the previous SHA256SUMS.
 */
function uploadCatalog(catalogFiles, { catalogRelease, newAssetPaths }, targetCommit) {
  const uploadBatches = planCatalogUploadBatches(catalogFiles, newAssetPaths, ASSET_UPLOAD_BATCH_SIZE);
  if (catalogRelease) {
    for (const assetBatch of uploadBatches) runGhIdempotent(["release", "upload", CATALOG_TAG, ...assetBatch, "-R", RELEASE_REPOSITORY, "--clobber"]);
  } else {
    runCommand("gh", ["release", "create", CATALOG_TAG, ...uploadBatches.flat(), "-R", RELEASE_REPOSITORY, "--target", targetCommit,
      "--title", "Plugin catalog", "--notes", renderCatalogReleaseNotes(), "--latest"]);
  }
  assertUploadedDigests(uploadBatches.flat());
}

/** Re-reads the `catalog` release and refuses when an uploaded asset's GitHub digest differs from the local file. */
function assertUploadedDigests(uploadedPaths) {
  const mismatches = findUploadedDigestMismatches(uploadedPaths, viewRelease(CATALOG_TAG)?.assets ?? [], (filePath) => sha256Hex(readFileSync(filePath)));
  if (mismatches.length > 0) throw new Error(`the ${CATALOG_TAG} release does not hold what was uploaded:\n  ${mismatches.join("\n  ")}`);
  console.error(`catalog: ${uploadedPaths.length} uploaded assets checked against the release digests`);
}

function renderCatalogReleaseNotes() {
  return [
    "Catalog of every published graphrt plugin, updated in place on each publish.",
    "",
    `- \`${CATALOG_V2_INDEX_NAME}\`: ${releaseAssetUrl(CATALOG_TAG, CATALOG_V2_INDEX_NAME)} (schema 2, slim; each entry links its detail file)`,
    "- `plugin-<name>-<version>.json`: immutable per-version details (node config schemas and outputs, tool descriptions)",
    `- \`index.json\`: ${releaseAssetUrl(CATALOG_TAG, "index.json")} (schema 1, for older apps)`,
    "- `index-v2.json.minisig`, `index.json.minisig`: minisign signatures of both indexes (public key: `catalog-signing.pub` in the repository)",
    `- \`SHA256SUMS\`: ${releaseAssetUrl(CATALOG_TAG, "SHA256SUMS")}`,
    "- `icon-<plugin>-<sha256 prefix>.svg`: plugin icons, named by content (each catalog entry's `icon_url`)",
    "- Agent skills are the `skills` list of `index-v2.json`; their archives are assets of the `skill-<name>-v<version>` releases",
    "",
    "See the repository README (Install) for the format.",
  ].join("\n");
}

/** Downloads a live catalog index (`index.json` by default), or returns null when there is no catalog release yet. */
function downloadLiveCatalog(outputDirectory, indexName = "index.json") {
  if (!viewRelease(CATALOG_TAG)) return null;
  const downloadDirectory = join(outputDirectory, "published", CATALOG_TAG);
  mkdirSync(downloadDirectory, { recursive: true });
  runGhIdempotent(["release", "download", CATALOG_TAG, "-R", RELEASE_REPOSITORY, "-p", indexName, "-D", downloadDirectory, "--clobber"]);
  return JSON.parse(readFileSync(join(downloadDirectory, indexName), "utf8"));
}

/** Rebuilds the catalog from published tarballs only; plugin releases are not touched. */
function rebuildCatalogOnly(options) {
  rmSync(options.outputDirectory, { recursive: true, force: true });
  return collectOtherPublishedPlugins(new Set(), options.outputDirectory);
}

/**
 * Refuses a --catalog-only rebuild that would change a published plugin of the live catalog. Compared after the
 * pre-release split and the yank filter (what the catalog really lists): a plugin whose newest release is a
 * pre-release keeps its stable entry, and a yanked version is left out on purpose (`withheld`).
 */
function assertNoCatalogRegressions(options, listedPlugins, withheld) {
  const liveCatalog = downloadLiveCatalog(options.outputDirectory);
  const regressions = liveCatalog ? findCatalogRegressions(liveCatalog, listedPlugins.map(({ catalogEntry }) => catalogEntry), { withheld }) : [];
  if (regressions.length > 0) throw new Error(`rebuilt catalog would change published plugins:\n${regressions.join("\n")}`);
}

/** The GitHub side of skill releases (skill-release.mjs): read with gh, created once, never modified. */
function createGithubSkillReleases({ outputDirectory }, targetCommit) {
  return {
    planAction: (releaseTag, tarballName) => planReleaseAction(viewRelease(releaseTag), tarballName),
    downloadAsset: (releaseTag, tarballName) => downloadReleaseAsset(releaseTag, tarballName, outputDirectory),
    uploadAsset: (releaseTag, tarballPath) => uploadMissingAsset(releaseTag, tarballPath),
    createRelease(packed, notes) {
      const notesPath = join(outputDirectory, `${packed.tag}.notes.md`);
      writeFileSync(notesPath, notes);
      const releaseArguments = ["release", "create", packed.tag, packed.tarballPath, "-R", RELEASE_REPOSITORY, "--target", targetCommit,
        "--title", `Skill ${packed.name} ${packed.version}`, "--notes-file", notesPath, "--latest=false"];
      if (isPrereleaseVersion(packed.version)) releaseArguments.push("--prerelease");
      runCommand("gh", releaseArguments);
    },
  };
}

/**
 * Releases the skills that have no release yet (not with --catalog-only) and returns the published ones. With
 * --catalog-only it refuses when a skill of the live `index-v2.json` would be dropped or changed.
 *
 * @returns `{released, skipped}` from releaseSkills (object)
 * @throws Error - For the --catalog-only refusal or a failing gh command; a skill that fails its checks is skipped
 */
function collectSkills(options, targetCommit) {
  mkdirSync(options.outputDirectory, { recursive: true });
  const skills = releaseSkills({
    outputDirectory: options.outputDirectory,
    dryRun: options.dryRun,
    catalogOnly: options.catalogOnly,
    releases: createGithubSkillReleases(options, targetCommit),
    guard: releaseGuard(options.outputDirectory),
    assertCommitted: (repositoryPath) => assertPluginMatchesTarget(repositoryPath, targetCommit),
  });
  const liveCatalog = options.catalogOnly ? downloadLiveCatalog(options.outputDirectory, CATALOG_V2_INDEX_NAME) : null;
  if (liveCatalog) {
    const regressions = findSkillCatalogRegressions(liveCatalog, skills.released.map(({ catalogEntry }) => catalogEntry));
    if (regressions.length > 0) throw new Error(`rebuilt catalog would change published skills:\n${regressions.join("\n")}`);
  }
  return skills;
}

/**
 * The GitHub side of community mirroring: mirror releases are read with gh and created once, never modified.
 *
 * @param options - `{outputDirectory}` (object)
 * @param targetCommit - Commit new mirror tags point at (string)
 * @returns The `mirror` object community-ingest.mjs expects (object)
 */
function createGithubMirror({ outputDirectory }, targetCommit) {
  return {
    // A mirror release without its tarball (a half-created one) reads as "not mirrored": the ingest then verifies
    // a fresh repack and createMirrorRelease resumes the release.
    readMirroredTarball(releaseTag, tarballName) {
      if (planReleaseAction(viewRelease(releaseTag), tarballName) !== "exists") return null;
      return downloadReleaseAsset(releaseTag, tarballName, outputDirectory);
    },
    readMirrorNotes(releaseTag) {
      const result = runGhIdempotent(["release", "view", releaseTag, "-R", RELEASE_REPOSITORY, "--json", "body"]);
      return JSON.parse(result.stdout).body ?? null;
    },
    createMirrorRelease({ releaseTag, tarballPath, title, notes, prerelease }) {
      const notesPath = join(outputDirectory, `${releaseTag}.notes.md`);
      writeFileSync(notesPath, notes);
      if (planReleaseAction(viewRelease(releaseTag), basename(tarballPath)) === "upload") {
        // Resume a half-created mirror: its notes must record the upload this repack was made from.
        runCommand("gh", ["release", "edit", releaseTag, "-R", RELEASE_REPOSITORY, "--notes-file", notesPath]);
        uploadMissingAsset(releaseTag, tarballPath);
        return;
      }
      const releaseArguments = ["release", "create", releaseTag, tarballPath, "-R", RELEASE_REPOSITORY, "--target", targetCommit,
        "--title", title, "--notes-file", notesPath, "--latest=false"];
      if (prerelease) releaseArguments.push("--prerelease");
      runCommand("gh", releaseArguments);
    },
  };
}

/** sha256 of a `catalog` release asset (or undefined when it is not published), for the community detail-file check. */
function createPublishedCatalogLookup(outputDirectory) {
  let publishedAssets = null;
  return (assetName) => {
    publishedAssets ??= viewRelease(CATALOG_TAG)?.assets ?? [];
    const publishedAsset = publishedAssets.filter((asset) => asset.name === assetName);
    return publishedAsset.length === 0 ? undefined : readPublishedSha256ByName(publishedAsset, outputDirectory).get(assetName);
  };
}

/**
 * Ingests every community-plugins.json entry; never throws for a bad entry or registry file.
 *
 * @returns `{released, skipped}` (Promise<object>)
 */
async function collectCommunityPlugins(options, targetCommit) {
  let registry;
  try {
    registry = readCommunityPlugins();
  } catch (error) {
    console.error(`community: skipping every community plugin, community-plugins.json is unreadable: ${error.message}`);
    return { released: [], skipped: [{ name: "community-plugins.json", source: COMMUNITY_SOURCE, reason: error.message }] };
  }
  const submissionAccess = marketplaceSubmissionAccess(options);
  const { store: marketplaceStore = null, ...submissionContext } = submissionAccess;
  // Versions published automatically (community-auto-updates.json, docs/plans/marketplace-auto-version-update.md). Off unless MARKETPLACE_AUTOUPDATE=1;
  // with no entries (the file missing or empty) this is an empty Map and the ingest below is the one that exists without it.
  let derived = new Map();
  try {
    ({ derived } = prepareAutoUpdates({
      root: REPO_ROOT, registry, state: readMarketplaceState(), now: Date.now(), switchOn: process.env.MARKETPLACE_AUTOUPDATE === "1" && !options.catalogOnly && !options.skillsOnly,
      store: marketplaceStore, mirror: submissionContext.blobMirror ?? null, officialNames: new Set(listPluginNames()), workDirectory: join(options.outputDirectory, "auto-updates"),
    }));
  } catch (error) {
    console.error(`auto-update: the automatic updates are not used (${String(error.message).slice(0, 120)})`);
  }
  const ingested = await ingestCommunityPlugins(registry, {
    derived,
    // The tarballs the build job made for them (verified by sha256 with packed.json); with `--from-packed` this job builds none.
    derivedTarballs: options.derivedTarballs,
    // A mirror release of a community plugin on GitHub is listed only when its tarball is already in the signed catalog, or is the repack of the reviewed upload (F1).
    mirrorTrust: ({ pluginName, version, sha256 }) => releaseGuard(options.outputDirectory).peek({ kind: "plugin", name: pluginName, version, artifacts: [{ tarballName: tarballNameFor(pluginName, version), sha256 }], local: null }).ok,
    onMirrorRefused: ({ pluginName, version, why }) => releaseGuard(options.outputDirectory).refuse("plugin", pluginName, version, why),
    requirePrebuiltDerived: Boolean(options.fromPacked),
    officialNames: listRepoDirectoryNames(),
    workDirectory: join(options.outputDirectory, "community"),
    catalogOnly: options.catalogOnly || options.skillsOnly,
    dryRun: options.dryRun,
    graphrtBinary: selectCommunityGraphrtBinary(process.env, console.error),
    mirror: createGithubMirror(options, targetCommit),
    downloadTarball: (url) => downloadHttpsBytes(url),
    // Marketplace submissions (MARKETPLACE_PUBLISH with the marketplace role): uploads from the quarantine, mirrors
    // to the marketplace's blobs. Without it a submission entry is skipped with its reason.
    ...submissionContext,
    findPublishedCatalogSha256: createPublishedCatalogLookup(options.outputDirectory),
  });
  // The versions this run lists that were published automatically: the workflow marks their submissions `auto_published` once the marketplace upload
  // is done and checked (scripts/marketplace-auto-published.mjs), never before.
  const automatic = ingested.released.filter((item) => item.catalogEntry?.approval === "auto").flatMap((item) => {
    const chosen = derived.get(item.catalogEntry.name);
    return chosen && chosen.update.version === item.catalogEntry.version ? [{ submission: chosen.update.submission, plugin: item.catalogEntry.name, version: item.catalogEntry.version, baseVersion: chosen.update.base_version }] : [];
  });
  if (automatic.length > 0 && !options.dryRun) {
    mkdirSync(options.outputDirectory, { recursive: true });
    writeFileSync(join(options.outputDirectory, "auto-published.json"), `${JSON.stringify(automatic, null, 2)}\n`);
  }
  return ingested;
}

function marketplaceSubmissionAccess(options) {
  if (process.env.MARKETPLACE_PUBLISH !== "1") return {};
  const store = createS3Store(process.env[MARKETPLACE_BUCKET_VARIABLE]?.trim() || DEFAULT_MARKETPLACE_BUCKET);
  const workDirectory = join(options.outputDirectory, "submissions");
  return {
    store,
    blobMirror: createSubmissionMirror(store, workDirectory),
    downloadSubmission: (submissionId) => readSubmissionUpload(store, submissionId, workDirectory),
  };
}

/** Tests, packs and verifies plugins, then publishes missing releases; returns every published plugin. */
const GRAPHRT_REPOSITORY = "Graphrt/graphrt";

/**
 * The newest graphrt release, `MAJOR.MINOR.PATCH`. GRAPHRT_RELEASED_VERSION overrides the lookup (a dry run that
 * pretends a release is out, or a run without GitHub access).
 */
function readReleasedGraphrtVersion() {
  const override = process.env.GRAPHRT_RELEASED_VERSION;
  const tagName = override || runGhIdempotent(["api", `repos/${GRAPHRT_REPOSITORY}/releases/latest`, "--jq", ".tag_name"]).stdout.trim();
  const version = graphrtVersionFromTag(tagName);
  if (!version) throw new Error(`cannot read the newest graphrt release from \`${tagName}\` (expected vMAJOR.MINOR.PATCH)`);
  return version;
}

/** Holds back plugins whose `min_graphrt_version` no graphrt release meets yet (see planGraphrtHolds). */
function holdPluginsForGraphrt(pluginNames) {
  const manifests = pluginNames.map((pluginName) => JSON.parse(readFileSync(join(REPO_ROOT, pluginName, MANIFEST_FILE_NAME), "utf8")));
  if (!manifests.some((manifest) => manifest.min_graphrt_version)) return { releasable: pluginNames, held: [] };
  const { releasable, held } = planGraphrtHolds(manifests, readReleasedGraphrtVersion(), compareGraphrtVersions);
  for (const { name, needs, released } of held) {
    console.error(`${name}: held back, it needs graphrt ${needs} and the newest graphrt release is ${released}; the catalog keeps its previous release`);
  }
  return { releasable, held: held.map(({ name, needs, released }) => ({ name, reason: `needs graphrt ${needs}, newest graphrt release is ${released}` })) };
}

/** Runs the tests of the plugins and returns the names that passed: the job without credentials (`--test-only`) or a local run. */
function runTests(options, targetCommit) {
  const tested = selectPassingPlugins(options.pluginNames);
  const { releasable: passing, held } = holdPluginsForGraphrt(tested.passing);
  const skipped = [...tested.skipped, ...held];
  // A notice, not an error: holding a plugin until graphrt is released is the intended outcome.
  if (process.env.GITHUB_ACTIONS === "true") held.forEach(({ name, reason }) => console.log(`::notice title=plugin ${name}::held back: ${reason}`));
  passing.forEach((pluginName) => assertPluginMatchesTarget(pluginName, targetCommit));
  return { passing, skipped };
}

/** Packs the plugins and checks every tarball. No credential and no plugin code: `npm ci --ignore-scripts` of a staging copy, then verification. */
function packAndVerify(passing, outputDirectory) {
  rmSync(outputDirectory, { recursive: true, force: true });
  const packedPlugins = packPlugins(passing, outputDirectory);
  for (const artifact of packedPlugins.flatMap((packed) => packed.artifacts)) {
    const verified = verifyTarball(artifact.tarballPath, { graphrtBinary: process.env.GRAPHRT_BIN || null });
    if (process.env.GRAPHRT_BIN && !verified.graphrtChecked) console.error(`${artifact.tarballName}: verified without graphrt (built for ${verified.platform})`);
  }
  return packedPlugins;
}

function publishPlugins(options, targetCommit) {
  let packedPlugins;
  let skipped;
  let passing;
  if (options.fromPacked) {
    // The job that holds the key: it takes finished tarballs, recomputes their sha256 and runs no plugin code.
    let communityNames = [];
    try {
      communityNames = Object.keys(readCommunityPlugins());
    } catch {
      communityNames = [];
    }
    const read = readPacked(options.fromPacked, { expectedSha256: options.packedSha256, commit: targetCommit, knownNames: listPluginNames(), knownCommunityNames: communityNames });
    options.derivedTarballs = read.derived;
    packedPlugins = read.packedPlugins;
    skipped = read.skipped;
    passing = packedPlugins.map(({ name }) => name);
    options.outputDirectory = options.fromPacked;
  } else {
    ({ passing, skipped } = runTests(options, targetCommit));
    packedPlugins = packAndVerify(passing, options.outputDirectory);
  }
  const released = publishPluginReleases(packedPlugins, { targetCommit, outputDirectory: options.outputDirectory, dryRun: options.dryRun });
  released.push(...collectOtherPublishedPlugins(new Set(passing), options.outputDirectory));
  return { released, skipped };
}

/** Whether the marketplace already serves the tarball of a community version (its public blob): a plain request, no credential, and any doubt is "no". */
async function isPublicBlob(plugin, version) {
  try {
    const response = await fetch(submissionTarballUrl(tarballNameFor(plugin, version)), { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(10_000) });
    return response.status === 200;
  } catch {
    return false;
  }
}

function logCatalogSummary(catalogFiles, uploadPlan, { catalogDirectory, dryRun, skillCount }) {
  const v1Note = catalogFiles.v1WithoutSchemas ? " (without node schemas)" : "";
  console.error(`catalog: index.json ${statSync(catalogFiles.indexPath).size} bytes${v1Note}; ${CATALOG_V2_INDEX_NAME} ${statSync(catalogFiles.indexV2Path).size} bytes; ${skillCount} agent skill(s) listed`);
  console.error(`catalog: ${catalogFiles.detailFiles.length} detail files staged in ${join(catalogDirectory, DETAIL_STAGING_DIRECTORY_NAME)}, ${uploadPlan.newDetailPaths.length} not yet on the ${CATALOG_TAG} release`);
  console.error(`catalog: ${catalogFiles.iconPaths.length} icons staged in ${join(catalogDirectory, ICON_STAGING_DIRECTORY_NAME)}, ${uploadPlan.newIconPaths.length} not yet on the ${CATALOG_TAG} release${dryRun ? " (dry run: nothing uploaded)" : ""}`);
}

/** One GitHub error annotation per skipped community entry or skill: visible on the run, without failing it. */
function annotateSkipped(label, skippedEntries) {
  for (const { name, reason } of skippedEntries) console.log(`::error title=${label} ${name}::${`skipped: ${reason}`.replace(/[\r\n%]/g, " ")}`);
}

/**
 * Writes the marketplace statements and head (lib/marketplace.mjs) into `<out>/marketplace/` from the index-v2.json
 * just built. Nothing is uploaded yet. Runs after the catalog upload and never fails the publish: the static catalog
 * is what clients read today, so a marketplace problem is reported (a GitHub error annotation) and the run goes on.
 *
 * @returns `{seq, statements, signed}`, or `{error}` when the files could not be built (object)
 */
function buildMarketplaceFiles(catalogFiles, catalogDirectory, options) {
  try {
    const indexV2 = JSON.parse(readFileSync(catalogFiles.indexV2Path, "utf8"));
    const prereleasesPath = join(catalogDirectory, PRERELEASES_FILE_NAME);
    const prereleasePlugins = existsSync(prereleasesPath) ? JSON.parse(readFileSync(prereleasesPath, "utf8")).plugins ?? [] : [];
    const built = writeMarketplaceFiles(join(options.outputDirectory, "marketplace"), { indexV2, catalogDirectory, prereleasePlugins, dryRun: options.dryRun });
    return { seq: built.head.seq, statements: built.statements.length, signed: built.signed };
  } catch (error) {
    console.error(`marketplace: not built: ${error.message}`);
    if (process.env.GITHUB_ACTIONS === "true") console.log(`::error title=marketplace::${error.message.replace(/[\r\n%]/g, " ")}`);
    return { error: error.message };
  }
}

async function main() {
  const options = parsePublishArguments(process.argv.slice(2));
  const targetCommit = runCommand("git", ["rev-parse", "--verify", `${options.target}^{commit}`]).stdout.trim();
  if (options.testOnly) {
    const { passing, skipped } = runTests(options, targetCommit);
    mkdirSync(options.outputDirectory, { recursive: true });
    writeTested(options.outputDirectory, { commit: targetCommit, tested: options.pluginNames, passing, skipped });
    console.log(JSON.stringify({ commit: targetCommit, passing, skipped }, null, 2));
    return;
  }
  if (options.packOnly) {
    const { passing, skipped } = readTested(options.testedPath, { commit: targetCommit, knownNames: listPluginNames() });
    const requested = new Set(options.pluginNames);
    const packedPlugins = packAndVerify(passing.filter((name) => requested.has(name)), options.outputDirectory);
    // The versions published automatically are built here too, in the job without credentials (their tarballs travel to the job that signs with the rest).
    let derived = [];
    try {
      derived = await buildDerivedTarballs({
        root: REPO_ROOT, registry: readCommunityPlugins(), state: readMarketplaceState(), now: Date.now(), switchOn: process.env.MARKETPLACE_AUTOUPDATE === "1",
        officialNames: new Set(listPluginNames()), outputDirectory: options.outputDirectory, workDirectory: join(options.outputDirectory, "auto-updates"),
        isPublished: isPublicBlob,
      });
    } catch (error) {
      console.error(`auto-update: no automatic version is built (${String(error.message).slice(0, 120)})`);
    }
    const { path, sha256 } = writePacked(options.outputDirectory, { commit: targetCommit, packedPlugins, skipped, derived });
    console.log(JSON.stringify({ commit: targetCommit, packed: packedPlugins.map(({ name, version, sha256: tarballSha256 }) => ({ name, version, sha256: tarballSha256 })), derived: derived.map(({ plugin, version, sha256: tarballSha256 }) => ({ plugin, version, sha256: tarballSha256 })), file: path, packedSha256: sha256 }, null, 2));
    return;
  }
  const published = options.catalogOnly || options.skillsOnly ? { released: rebuildCatalogOnly(options), skipped: [] } : publishPlugins(options, targetCommit);
  const { skipped } = published;
  // What the tests left out (a plugin whose tests fail): the only skips that are a decision of the repository. The skips of community plugins and skills are not on this
  // list: a refused or tampered release ends there too, and that is a loss, not a decision.
  const heldByTests = skipped.map(({ name }) => name);
  const { stable: unfiltered, prereleases } = splitPrereleases(published.released, options.outputDirectory);
  // Yanked versions (marketplace-state.json) are not listed in the static catalog either.
  const { kept: released, withheld } = withholdYankedFromStaticCatalog(unfiltered, readMarketplaceState(), COMMUNITY_SOURCE);
  for (const entry of withheld) console.error(`${entry} is yanked in marketplace-state.json; it is not listed in the static catalog`);
  if (options.catalogOnly || options.skillsOnly) assertNoCatalogRegressions(options, released, withheld);
  const community = await collectCommunityPlugins(options, targetCommit);
  // A community version yanked as malware is not in the static catalog either (the filter above leaves community entries alone).
  const communityListed = withholdMalwareFromCommunity(community.released, readMarketplaceState());
  for (const entry of communityListed.withheld) console.error(`${entry} is yanked as malware; it is not listed in the static catalog`);
  released.push(...communityListed.kept);
  skipped.push(...community.skipped);
  const skills = collectSkills(options, targetCommit);
  skipped.push(...skills.skipped);
  if (process.env.GITHUB_ACTIONS === "true") {
    annotateSkipped("community plugin", community.skipped);
    annotateSkipped("skill", skills.skipped);
  }
  const catalogDirectory = join(options.outputDirectory, "catalog");
  mkdirSync(catalogDirectory, { recursive: true });
  // The catalog never loses a plugin or skill of the signed references, whatever the reason (a refused release, a deleted one, a replaced asset, a community plugin or a skill
  // dropped on the way): checked on the final index, right before it is signed, so that nothing is signed or uploaded. The plugin releases on GitHub are done by now; the
  // exit code tells the workflow to leave the catalog alone but still apply a yank to the head.
  const sizeLeftOut = [];
  const signIndexes = (indexes, { dropped = [] } = {}) => {
    const { lost, rolledBack } = findCatalogLoss({ outputDirectory: options.outputDirectory, indexV2: indexes[0].catalog, heldByTests, sizeDropped: dropped.map(({ name }) => name) });
    if (lost.length > 0 || rolledBack.length > 0) throw new CatalogLossError(lost, rolledBack);
    // What the size rule left out is a decision of the rule (the largest community entries go first, from sizes that are signed): it is seen, it does not freeze the release.
    sizeLeftOut.push(...dropped.map(({ name }) => name));
    for (const { name, reason } of dropped) console.log(`::error title=community plugin ${name}::${`left out of the signed catalog: ${reason}`.replace(/[\r\n%]/g, " ")}`);
    return signCatalogIndexes(indexes, { dryRun: options.dryRun });
  };
  let catalogFiles;
  try {
    catalogFiles = writeCatalogFiles(catalogDirectory, released, { signIndexes, releasedSkills: skills.released, prereleasePlugins: prereleases });
  } catch (error) {
    if (!(error instanceof CatalogLossError)) throw error;
    const what = [...(error.lost.length > 0 ? [`lose ${error.lost.join(", ")}, which the signed catalog lists`] : []), ...(error.rolledBack.length > 0 ? [`roll back ${error.rolledBack.join(", ")}, below the version the signed catalog has`] : [])].join(" and ");
    console.log(`::error title=the catalog is not signed or uploaded::it would ${what} (an existing release was refused, replaced or deleted, or a community plugin or skill was dropped; restore it, or its signed bytes, or remove or yank it by a commit, and run again)`);
    console.error(`publish-plugins: the catalog is not signed or uploaded: it would ${what}`);
    process.exitCode = CATALOG_LOSS_EXIT_CODE;
    return;
  }
  skipped.push(...catalogFiles.skipped);
  const droppedNames = new Set(catalogFiles.skipped.map(({ name }) => name));
  const listed = released.filter(({ catalogEntry }) => !droppedNames.has(catalogEntry.name));
  const uploadPlan = planCatalogUpload(catalogFiles, options.outputDirectory);
  logCatalogSummary(catalogFiles, uploadPlan, { catalogDirectory, dryRun: options.dryRun, skillCount: skills.released.length });
  if (!options.dryRun) uploadCatalog(catalogFiles, uploadPlan, targetCommit);
  const marketplace = buildMarketplaceFiles(catalogFiles, catalogDirectory, options);
  const icons = { staged: catalogFiles.iconPaths.length, toUpload: uploadPlan.newIconPaths.map((iconPath) => basename(iconPath)) };
  const details = { staged: catalogFiles.detailFiles.length, toUpload: uploadPlan.newDetailPaths.map((detailPath) => basename(detailPath)) };
  const releasedSkills = skills.released.map(({ name, version, sha256 }) => ({ name, version, sha256 }));
  const refused = existingReleaseGuard?.refusals ?? [];
  console.log(JSON.stringify({ dryRun: options.dryRun, catalogOnly: options.catalogOnly, skillsOnly: options.skillsOnly, target: targetCommit, marketplace, released: listed.map(({ catalogEntry }) => ({ name: catalogEntry.name, version: catalogEntry.version, sha256: catalogEntry.sha256, source: catalogEntry.source })), skills: releasedSkills, icons, details, skipped, refused: refused.map(({ kind, name, version }) => ({ kind, name, version })) }, null, 2));
  // The run is red, but the rest was released: exit code 3 says "everything else went out, an existing release was refused" (release.yml goes on to the marketplace and then fails).
  if (refused.length > 0) {
    console.error(`${refused.length} existing GitHub release(s) were refused (never signed, not this run's build): ${refused.map(({ kind, name, version }) => `${kind} ${name} ${version}`).join(", ")}`);
    process.exitCode = REFUSED_RELEASE_EXIT_CODE;
  }
  // What the size rule left out is a decision of the rule and does not stop the release, but a plugin that is gone from the catalog for lack of room is seen: the run is red (the
  // same exit code as a refused release: everything else went out, the last step of release.yml fails the run).
  if (sizeLeftOut.length > 0) {
    console.error(`${sizeLeftOut.length} community plugin(s) were left out of the catalog because it is full: ${sizeLeftOut.join(", ")}`);
    process.exitCode = REFUSED_RELEASE_EXIT_CODE;
  }
}

const REFUSED_RELEASE_EXIT_CODE = 3;
// The catalog would lose a signed plugin or skill: it is not signed or uploaded, the run ends red, and a yank of the same run still reaches the head (release.yml).
const CATALOG_LOSS_EXIT_CODE = 4;

class CatalogLossError extends Error {
  constructor(lost, rolledBack = []) {
    super(`the catalog would lose ${lost.join(", ")} and roll back ${rolledBack.join(", ")}`);
    this.lost = lost;
    this.rolledBack = rolledBack;
  }
}

/**
 * What the catalog about to be signed would lose from the signed references (scripts/lib/signed-catalog.mjs `lostSignedEntries`), minus what was left out on purpose:
 * a plugin whose current signed version is yanked (state, malware yanks included: not by name, so that an old yank frees nothing), a plugin whose tests fail, what the size
 * rule leaves out, and what this repository no longer has.
 *
 * @param input.indexV2 - The final `index-v2.json` about to be signed (object)
 * @returns `{lost, rolledBack}`: `["plugin alpha", ...]` and `["plugin alpha 1.1.0 -> 1.0.0", ...]` (object)
 */
function findCatalogLoss({ outputDirectory, indexV2, heldByTests, sizeDropped = [] }) {
  const listed = new Set([...(indexV2.plugins ?? []).map(({ name }) => `plugin:${name}`), ...(indexV2.skills ?? []).map(({ name }) => `skill:${name}`)]);
  const inRepository = new Set([...listPluginNames().map((name) => `plugin:${name}`), ...Object.keys(readCommunityPlugins()).map((name) => `plugin:${name}`), ...listSkillNames().map((name) => `skill:${name}`)]);
  const onPurpose = new Set([...heldByTests.map((name) => `plugin:${name}`), ...sizeDropped.map((name) => `plugin:${name}`)]);
  const state = readMarketplaceState();
  const isYanked = (kind, name, version) => kind === "plugin" && Boolean(state?.plugins?.[name]?.yanked?.[version]);
  const isPinned = (kind, name, version) => kind === "plugin" && state?.plugins?.[name]?.stable === version;
  const guard = releaseGuard(outputDirectory);
  return { lost: guard.lostSigned({ listed, inRepository, onPurpose, isYanked, isPrerelease: isPrereleaseVersion }), rolledBack: guard.rolledBack({ indexV2, isYanked, isPinned }) };
}

main().catch((error) => {
  console.error(`publish-plugins: ${error.message}`);
  process.exit(1);
});
