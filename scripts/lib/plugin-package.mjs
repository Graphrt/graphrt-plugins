/**
 * Builds release tarballs for graphrt plugins.
 *
 * A release tarball holds one top-level directory `<name>/` that is ready to run:
 * the plugin's tracked files (tests excluded), its synced `lib/shared`, its
 * production npm dependencies (no browsers, no `.bin` links) and a
 * `graphrt-plugin.json` whose `checksums` pin every `.mjs`/`.js`/`.cjs`/`.json`
 * file outside `node_modules` (the manifest itself cannot pin itself).
 * `node_modules` is not pinned: npm already verified it against the lockfile's
 * integrity hashes, and hashing thousands of Playwright files before every
 * plugin start would slow every run.
 *
 * A "native" plugin (its production dependencies need platform-specific packages, such as the DuckDB or sharp
 * bindings) is packed once per platform of NATIVE_PLATFORMS into `<name>-<version>-<platform>.tar.gz`, each with
 * the binding of that platform only (see native-platforms.mjs). Every other plugin gets one `<name>-<version>.tar.gz`.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { REPO_ROOT } from "../plugins.mjs";
import { ICON_FILE_NAME, readPluginIcon } from "./plugin-icons.mjs";
import { displayNameFor } from "./plugin-names.mjs";
import { readPluginStatuses, statusForPlugin } from "./plugin-status.mjs";
import { SANDBOX_PERMISSION_KEYS, appRequirementFields, readDeclaredRequirements } from "./app-requirements.mjs";
import { pluginHostFields, readPluginHosts } from "./plugin-hosts.mjs";
import { describeRuntimes, readRepositoryWasmRuntimes } from "./plugin-runtimes.mjs";
import { SETTINGS_FILE_NAME, parsePluginSettings } from "./plugin-settings.mjs";
import { createTarGz, readTarGz } from "./tar-archive.mjs";
import {
  NATIVE_PLATFORMS, PRIMARY_NATIVE_PLATFORM, assertPlatformTree, npmPlatformArguments, planNativePlatforms, pruneOtherLibcPackages,
  pruneOrphanedOptionalPackages, readProductionLockfile,
} from "./native-platforms.mjs";

export { NATIVE_PLATFORMS, PRIMARY_NATIVE_PLATFORM };

export const MANIFEST_FILE_NAME = "graphrt-plugin.json";
export const README_FILE_NAME = "README.md";
export const RELEASE_REPOSITORY = process.env.GRAPHRT_PLUGINS_REPOSITORY || "Graphrt/graphrt-plugins";
export const CATALOG_TAG = "catalog";
export const CATALOG_SCHEMA_VERSION = 1;
export const NODE_REQUIREMENT = ">=20";
/** Catalog `source` of plugins built from this monorepo; readers treat a missing `source` as this. */
export const OFFICIAL_SOURCE = "official";
/** Catalog `source` of third-party plugins listed in community-plugins.json, reviewed and mirrored here. */
export const COMMUNITY_SOURCE = "community";
/** Catalog `publisher` of official plugins. */
export const OFFICIAL_PUBLISHER = "graphrt";

const PINNED_EXTENSIONS = [".mjs", ".js", ".cjs", ".json", ".py"];
/** Lockfiles a Python plugin's `environment` installs from: pinned, so a changed lock fails the start. */
const PINNED_FILE_NAMES = new Set(["requirements.txt", "uv.lock"]);
/** `runtime` of an MCP server preset: no code, a remote MCP server the host connects. */
export const MCP_RUNTIME = "mcp";

/**
 * The file a process plugin's host runs: the first argument that is not a flag (`plugin.mjs`, or `plugin.py` for
 * `python -u plugin.py`).
 *
 * @param manifest - A plugin manifest (object)
 * @returns Its path inside the plugin directory, `plugin.mjs` when args name none (string)
 */
export function entrypointOf(manifest) {
  const file = (Array.isArray(manifest?.args) ? manifest.args : []).find((arg) => typeof arg === "string" && !arg.startsWith("-"));
  return (file ?? "plugin.mjs").replace(/^\.\//, "");
}

/**
 * Says whether a manifest is an MCP server preset (`runtime: mcp`): it ships no plugin.mjs, its tools come from
 * the server, and every shipped file (the guide above all) is pinned instead of the entrypoint.
 *
 * @param manifest - A plugin manifest (object)
 * @returns True for `runtime: mcp` (boolean)
 */
export function isMcpPreset(manifest) {
  return manifest?.runtime === MCP_RUNTIME;
}
const EXCLUDED_SOURCE_DIRECTORIES = new Set(["test", "node_modules"]);
// Catalog-only files: the icon is published with the catalog, so changing it needs no plugin release.
const EXCLUDED_SOURCE_FILES = new Set([ICON_FILE_NAME]);
const FORBIDDEN_PATH_PATTERNS = [
  { pattern: /(^|\/)\.env($|\.)/, reason: "environment file" },
  { pattern: /(^|\/)\.claude(\/|$)/, reason: "Claude session data" },
  { pattern: /(^|\/)\.cache(\/|$)/, reason: "cache directory" },
  { pattern: /(^|\/)\.git(\/|$)/, reason: "git metadata" },
  { pattern: /(^|\/)\.DS_Store$/, reason: "Finder metadata" },
  { pattern: /(^|\/)(profile|user-data-dir)(\/|$)/i, reason: "browser profile" },
  { pattern: /(^|\/)ms-playwright(\/|$)/, reason: "Playwright browser download" },
  { pattern: /\.(pem|key|p12)$/, reason: "key material" },
];

/**
 * Largest `index.json` the graphrt-builder-desktop app downloads (its `MAX_CATALOG_BYTES`: 16 MiB since Desktop
 * 0.1.1). A bigger catalog fails there and the app silently keeps its saved copy, so the full catalog must fit.
 */
export const MAX_CATALOG_BYTES = 16 * 1024 * 1024;

/**
 * The 2 MiB `MAX_CATALOG_BYTES` of Desktop 0.1.0. The published `index.json` stays within it (without node schemas
 * when the full catalog is larger, see renderCatalogTextWithinLimit), so that release keeps loading the catalog
 * instead of silently keeping an old copy.
 */
export const LEGACY_MAX_CATALOG_BYTES = 2 * 1024 * 1024;

/**
 * Serialises the catalog as compact JSON (node config schemas make the indented form ~75% larger).
 *
 * @param catalog - Catalog from buildCatalog (object)
 * @param maxBytes - Size limit (number, default MAX_CATALOG_BYTES)
 * @returns `index.json` text, newline-terminated (string)
 * @throws Error - When the text is larger than maxBytes
 */
export function renderCatalogText(catalog, maxBytes = MAX_CATALOG_BYTES) {
  const catalogText = `${JSON.stringify(catalog)}\n`;
  const sizeBytes = Buffer.byteLength(catalogText);
  if (sizeBytes > maxBytes) {
    throw new Error(`index.json is ${sizeBytes} bytes; the desktop app accepts at most ${maxBytes}. Raise its limit (and this one) first`);
  }
  return catalogText;
}

/**
 * Serialises the v1 catalog so that it always fits: in full while it fits in `maxBytes`, else without the
 * nodes' `config_schema` and `outputs` (v1 readers treat both as optional; v2 detail files carry them).
 * The default is the legacy 2 MiB, so that every released Desktop can download the published `index.json`.
 *
 * @param catalog - Catalog from buildCatalog (object)
 * @param maxBytes - Size limit (number, default LEGACY_MAX_CATALOG_BYTES)
 * @returns `{catalogText, withoutSchemas, fullSizeBytes}`; withoutSchemas is true when the schemas were dropped (object)
 * @throws Error - When even the catalog without schemas is larger than maxBytes
 */
export function renderCatalogTextWithinLimit(catalog, maxBytes = LEGACY_MAX_CATALOG_BYTES) {
  const fullText = `${JSON.stringify(catalog)}\n`;
  const fullSizeBytes = Buffer.byteLength(fullText);
  if (fullSizeBytes <= maxBytes) return { catalogText: fullText, withoutSchemas: false, fullSizeBytes };
  const plugins = catalog.plugins.map((entry) => stripCatalogEntrySchemas(entry));
  return { catalogText: renderCatalogText({ ...catalog, plugins }, maxBytes), withoutSchemas: true, fullSizeBytes };
}

/**
 * A v1 catalog entry without its nodes' `config_schema` and `outputs`, as index.json carries it when the full
 * catalog would be too large.
 *
 * @param catalogEntry - Entry from buildCatalogEntry or assembleCatalogEntry (object)
 * @returns The stripped copy (object)
 */
export function stripCatalogEntrySchemas(catalogEntry) {
  return { ...catalogEntry, nodes: catalogEntry.nodes.map(({ kind, title, description }) => ({ kind, title, description })) };
}

/** @returns Tag of a plugin release, e.g. `meta-api-v0.1.0` (string) */
export function releaseTagFor(pluginName, pluginVersion) {
  return `${pluginName}-v${pluginVersion}`;
}

/**
 * @param pluginName - Plugin name (string)
 * @param pluginVersion - Plugin version (string)
 * @param platform - A NATIVE_PLATFORMS entry for the tarball of a native plugin, or null (string|null, default null)
 * @returns Asset name of a plugin tarball, e.g. `meta-api-0.1.0.tar.gz` or `duckdb-0.1.1-linux-x64.tar.gz` (string)
 */
export function tarballNameFor(pluginName, pluginVersion, platform = null) {
  return platform ? `${pluginName}-${pluginVersion}-${platform}.tar.gz` : `${pluginName}-${pluginVersion}.tar.gz`;
}

/**
 * Reads the platform out of a plugin tarball name.
 *
 * @param tarballName - Asset name (string)
 * @param pluginName - Plugin name (string)
 * @param pluginVersion - Plugin version (string)
 * @returns `{platform}`, platform null for the one tarball of a plugin that is not native, or null when the name is
 *   not a tarball of that plugin version (object|null)
 */
export function parseTarballName(tarballName, pluginName, pluginVersion) {
  if (tarballName === tarballNameFor(pluginName, pluginVersion)) return { platform: null };
  const platform = NATIVE_PLATFORMS.find((candidate) => tarballName === tarballNameFor(pluginName, pluginVersion, candidate));
  return platform ? { platform } : null;
}

/** @returns Public download URL of a release asset (string) */
export function releaseAssetUrl(releaseTag, assetName) {
  return `https://github.com/${RELEASE_REPOSITORY}/releases/download/${releaseTag}/${assetName}`;
}

/**
 * Lists every plugin directory at the repository root (a directory holding graphrt-plugin.json).
 *
 * @returns Plugin names sorted alphabetically (string[])
 */
export function listPluginNames() {
  return readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(REPO_ROOT, entry.name, MANIFEST_FILE_NAME)))
    .map((entry) => entry.name)
    .sort();
}

/**
 * Reads a plugin's source manifest and checks it can be released.
 *
 * @param pluginName - Plugin name (string)
 * @param sourceDirectory - The plugin's directory (string, default: `<repo>/<pluginName>`)
 * @returns The parsed manifest (object)
 * @throws Error - When the manifest name does not match the plugin name or the version is missing
 */
export function readSourceManifest(pluginName, sourceDirectory = join(REPO_ROOT, pluginName)) {
  const manifest = JSON.parse(readFileSync(join(sourceDirectory, MANIFEST_FILE_NAME), "utf8"));
  if (manifest.name !== pluginName) throw new Error(`${pluginName}: manifest name \`${manifest.name}\` must match the directory`);
  if (!/^\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?$/.test(manifest.version ?? "")) {
    throw new Error(`${pluginName}: manifest version \`${manifest.version}\` must be semver`);
  }
  if (manifest.checksums) throw new Error(`${pluginName}: source manifest must not carry checksums (they are added when packing)`);
  return manifest;
}

/**
 * Packs one plugin into `<outputDirectory>/<name>-<version>.tar.gz` or, for a native plugin, into one
 * `<outputDirectory>/<name>-<version>-<platform>.tar.gz` per platform its lockfile has bindings for.
 *
 * @param pluginName - Plugin name (string)
 * @param options - Packing options
 * @param options.outputDirectory - Where the tarball is written (string)
 * @param options.sourceDirectory - The plugin's git-tracked directory (string, default: `<repo>/<pluginName>`); another
 *   directory packs a plugin that lives outside this repo, e.g. a community plugin in its own repository
 * @param options.includeIcon - Ship the root `icon.svg` in the tarball (boolean, default false: official icons are
 *   published with the catalog instead; community tarballs must carry theirs)
 * @param options.commandEnvironment - Environment of the git and npm commands (object, default: process.env; a
 *   community rebuild passes an isolated one)
 * @param options.platformBuilds - Pack a native plugin per platform (boolean, default true; community plugins are
 *   listed with one tarball, so their packing passes false and verification refuses a native one)
 * @param options.commandTimeoutMs - Longest `npm ci` may run, in milliseconds (number, default none: a release has no limit of its own;
 *   the review queue of marketplace submissions sets one so a dependency that never answers cannot hold the queue)
 * @param options.log - Receives warnings, such as a platform skipped for lack of a binding (function, default console.error)
 * @returns `{name, version, tag, tarballName, tarballPath, sha256, sizeBytes, artifacts, manifest, readmeText,
 *   settingsText}`. artifacts holds `{platform, tarballName, tarballPath, sha256, sizeBytes}` per tarball (platform
 *   null for a plugin that is not native); the top-level tarball fields are the one tarball, or the
 *   PRIMARY_NATIVE_PLATFORM one of a native plugin (object)
 * @throws Error - When npm fails, a symlink or forbidden file would be shipped, the manifest is invalid, or a
 *   native plugin has no binding for PRIMARY_NATIVE_PLATFORM or a staged tree lacks its binding
 */
export function packPlugin(pluginName, { outputDirectory, sourceDirectory = join(REPO_ROOT, pluginName), includeIcon = false, commandEnvironment = process.env, platformBuilds = true, log = console.error, commandTimeoutMs = undefined }) {
  const sourceManifest = readSourceManifest(pluginName, sourceDirectory);
  const nativePlan = platformBuilds ? planNativePlatforms(readProductionLockfile(sourceDirectory)) : null;
  if (nativePlan) {
    nativePlan.skipped.forEach(({ platform, reason }) => log(`${pluginName}: no ${platform} tarball, ${reason}`));
    if (!nativePlan.platforms.includes(PRIMARY_NATIVE_PLATFORM)) {
      throw new Error(`${pluginName}: native dependencies have no ${PRIMARY_NATIVE_PLATFORM} binding in package-lock.json (the catalog's top-level tarball must be ${PRIMARY_NATIVE_PLATFORM})`);
    }
  }
  const platforms = nativePlan ? nativePlan.platforms : [null];
  // The shipped files outside node_modules (manifest, README, settings) are the same in every platform's tarball.
  let shippedFiles = null;
  const artifacts = platforms.map((platform) => {
    const packed = packArtifact(pluginName, sourceManifest, { outputDirectory, sourceDirectory, includeIcon, commandEnvironment, platform, commandTimeoutMs });
    shippedFiles ??= packed.shippedFiles;
    return packed.artifact;
  });
  const primary = artifacts.find((artifact) => artifact.platform === (nativePlan ? PRIMARY_NATIVE_PLATFORM : null));
  return {
    name: pluginName,
    version: sourceManifest.version,
    tag: releaseTagFor(pluginName, sourceManifest.version),
    tarballName: primary.tarballName,
    tarballPath: primary.tarballPath,
    sha256: primary.sha256,
    sizeBytes: primary.sizeBytes,
    artifacts,
    ...shippedFiles,
  };
}

/** Stages, installs and archives one tarball of a plugin (platform null: the one tarball of a plugin that is not native). */
function packArtifact(pluginName, sourceManifest, { outputDirectory, sourceDirectory, includeIcon, commandEnvironment, platform, commandTimeoutMs }) {
  const stagingRoot = join(outputDirectory, ".staging");
  const stagedDirectory = join(stagingRoot, pluginName);
  rmSync(stagedDirectory, { recursive: true, force: true });
  try {
    const mcpPreset = isMcpPreset(sourceManifest);
    copyTrackedSourceFiles(sourceDirectory, stagedDirectory, { includeIcon, commandEnvironment, entrypoint: mcpPreset ? null : entrypointOf(sourceManifest) });
    installProductionDependencies(stagedDirectory, commandEnvironment, platform, commandTimeoutMs);
    assertPlatformTree(stagedDirectory, platform);
    const stagedFiles = listStagedFiles(stagedDirectory);
    const releasedManifest = withChecksums(sourceManifest, computeChecksums(stagedDirectory, stagedFiles, { pinEveryFile: mcpPreset }));
    writeFileSync(join(stagedDirectory, MANIFEST_FILE_NAME), `${JSON.stringify(releasedManifest, null, 2)}\n`);
    const tarballBytes = createTarGz(buildArchiveEntries(stagedDirectory, pluginName), { mtimeSeconds: lastCommitTime(sourceDirectory, commandEnvironment) });
    const tarballName = tarballNameFor(pluginName, sourceManifest.version, platform);
    const tarballPath = join(outputDirectory, tarballName);
    writeFileSync(tarballPath, tarballBytes);
    return {
      artifact: { platform, tarballName, tarballPath, sha256: sha256Hex(tarballBytes), sizeBytes: tarballBytes.length },
      shippedFiles: {
        manifest: releasedManifest,
        readmeText: existsSync(join(stagedDirectory, README_FILE_NAME)) ? readFileSync(join(stagedDirectory, README_FILE_NAME), "utf8") : null,
        settingsText: existsSync(join(stagedDirectory, SETTINGS_FILE_NAME)) ? readFileSync(join(stagedDirectory, SETTINGS_FILE_NAME), "utf8") : null,
      },
    };
  } finally {
    rmSync(stagedDirectory, { recursive: true, force: true });
  }
}

/**
 * Lists the plugin files git tracks, minus tests and dotfiles, so untracked local
 * state (profiles, .env files, caches) can never reach a release.
 */
function copyTrackedSourceFiles(sourceDirectory, stagedDirectory, { includeIcon, commandEnvironment, entrypoint }) {
  // Run inside the plugin directory: `git ls-files -- .` prints paths relative to it.
  const gitResult = spawnSync("git", ["ls-files", "-z", "--", "."], { cwd: sourceDirectory, encoding: "utf8", env: commandEnvironment });
  if (gitResult.status !== 0) throw new Error(`${sourceDirectory}: git ls-files failed (the plugin must be in a git repository): ${gitResult.stderr}`);
  const trackedPaths = gitResult.stdout.split("\0").filter(Boolean);
  const shippedPaths = trackedPaths.filter((pluginPath) => isShippedSourcePath(pluginPath, { includeIcon }));
  if (entrypoint && !shippedPaths.includes(entrypoint)) throw new Error(`${sourceDirectory}: ${entrypoint} is not tracked by git`);
  for (const pluginPath of shippedPaths) {
    const sourcePath = join(sourceDirectory, pluginPath);
    if (!lstatSync(sourcePath).isFile()) throw new Error(`${sourceDirectory}: \`${pluginPath}\` is not a regular file`);
    mkdirSync(join(stagedDirectory, pluginPath, ".."), { recursive: true });
    cpSync(sourcePath, join(stagedDirectory, pluginPath));
  }
}

/**
 * Says whether a tracked plugin file goes into the release tarball.
 *
 * @param pluginPath - `/`-separated path inside the plugin directory (string)
 * @param options - Selection options
 * @param options.includeIcon - Keep the root icon.svg (boolean, default false; community tarballs carry it)
 * @returns False for tests, node_modules, dotfiles and catalog-only files such as icon.svg (boolean)
 */
export function isShippedSourcePath(pluginPath, { includeIcon = false } = {}) {
  const segments = pluginPath.split("/");
  if (EXCLUDED_SOURCE_DIRECTORIES.has(segments[0])) return false;
  const isShippedIcon = includeIcon && pluginPath === ICON_FILE_NAME;
  if (segments.length === 1 && EXCLUDED_SOURCE_FILES.has(pluginPath) && !isShippedIcon) return false;
  return !segments.some((segment) => segment.startsWith("."));
}

/**
 * Runs `npm ci --omit=dev` when the plugin has npm dependencies. Its output goes to stderr: npm prints `added N packages` to
 * stdout, and the stdout of publish-plugins.mjs is a JSON result that callers parse. Browser downloads and install scripts are
 * disabled: the host installs Playwright's Chromium later. Optional dependencies are left out, except for a
 * native plugin's tarball (platform set), where npm installs the optional packages of that platform only (the
 * bindings). The other libc's variants and optional packages nothing installed needs are removed afterwards.
 */
export function installProductionDependencies(stagedDirectory, commandEnvironment, platform = null, timeoutMs = undefined) {
  const packageJsonPath = join(stagedDirectory, "package.json");
  if (!existsSync(packageJsonPath)) return;
  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  if (Object.keys(packageJson.dependencies ?? {}).length === 0) return;
  if (!existsSync(join(stagedDirectory, "package-lock.json"))) throw new Error(`${stagedDirectory}: dependencies need a package-lock.json`);
  const npmResult = spawnSync(
    "npm",
    npmInstallArguments(platform),
    { cwd: stagedDirectory, stdio: ["ignore", 2, 2], env: { ...commandEnvironment, PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD: "1" }, ...(timeoutMs ? { timeout: timeoutMs, killSignal: "SIGKILL" } : {}) },
  );
  if (npmResult.error?.code === "ETIMEDOUT") throw new Error(`${stagedDirectory}: npm ci did not finish in ${timeoutMs / 1000} seconds and was stopped`);
  if (npmResult.status !== 0) throw new Error(`${stagedDirectory}: npm ci failed (exit ${npmResult.status})`);
  if (platform) {
    pruneOtherLibcPackages(join(stagedDirectory, "node_modules"), platform);
    pruneOrphanedOptionalPackages(stagedDirectory);
  }
  pruneDependencyExtras(join(stagedDirectory, "node_modules"));
}

/**
 * The `npm ci` arguments that stage a plugin's production dependencies.
 *
 * @param platform - A NATIVE_PLATFORMS entry for a native plugin's tarball, or null (string|null)
 * @returns Arguments after `npm` (string[]); without a platform they omit optional dependencies, with one they keep
 *   them and select that platform with `--os`, `--cpu` (and `--libc` on Linux)
 */
export function npmInstallArguments(platform = null) {
  const selection = platform ? npmPlatformArguments(platform) : ["--omit=optional"];
  return ["ci", "--omit=dev", ...selection, "--ignore-scripts", "--no-audit", "--no-fund", "--loglevel=error"];
}

const NPM_METADATA_DIRECTORIES = new Set([".bin", ".cache"]);
// Dependencies' own test suites (e.g. ssh2's fixture certificates) are never needed at runtime.
const PACKAGE_TEST_DIRECTORIES = new Set(["test", "tests", "__tests__"]);

/**
 * Drops what an installed plugin never needs from its node_modules: `.bin` link directories and
 * caches anywhere, and the test folders at each dependency's package root (not deeper, so a
 * runtime `lib/test` folder stays).
 *
 * @param nodeModulesDirectory - The staged plugin's node_modules (string)
 */
export function pruneDependencyExtras(nodeModulesDirectory) {
  if (!existsSync(nodeModulesDirectory)) return;
  for (const entry of readdirSync(nodeModulesDirectory, { withFileTypes: true, recursive: true })) {
    if (!entry.isDirectory()) continue;
    const isMetadata = NPM_METADATA_DIRECTORIES.has(entry.name);
    const isPackageTests = PACKAGE_TEST_DIRECTORIES.has(entry.name) && isPackageRoot(nodeModulesDirectory, entry.parentPath);
    if (isMetadata || isPackageTests) rmSync(join(entry.parentPath, entry.name), { recursive: true, force: true });
  }
}

// `node_modules/<name>` or `node_modules/@scope/<name>`, also inside nested node_modules folders.
function isPackageRoot(nodeModulesDirectory, directory) {
  const segments = relative(nodeModulesDirectory, directory).split(sep);
  const parentSegment = segments.at(-2);
  if (segments.length === 1) return !segments[0].startsWith("@");
  if (parentSegment === "node_modules") return !segments.at(-1).startsWith("@");
  return parentSegment?.startsWith("@") === true && (segments.length === 2 || segments.at(-3) === "node_modules");
}

/**
 * Walks the staged plugin and returns its files as `/`-separated relative paths.
 *
 * @throws Error - On a symlink, special file or forbidden path
 */
function listStagedFiles(stagedDirectory) {
  const stagedFiles = [];
  for (const entry of readdirSync(stagedDirectory, { withFileTypes: true, recursive: true })) {
    const relativePath = relative(stagedDirectory, join(entry.parentPath, entry.name)).split(sep).join("/");
    if (entry.isSymbolicLink()) throw new Error(`${stagedDirectory}: symlink \`${relativePath}\` cannot be shipped`);
    if (entry.isDirectory()) continue;
    if (!entry.isFile()) throw new Error(`${stagedDirectory}: \`${relativePath}\` is not a regular file`);
    assertAllowedPath(relativePath);
    stagedFiles.push(relativePath);
  }
  return stagedFiles.sort();
}

/**
 * Rejects paths that must never ship in a release.
 *
 * @param relativePath - Path inside the plugin directory (string)
 * @throws Error - When the path matches a forbidden pattern
 */
export function assertAllowedPath(relativePath) {
  const forbidden = FORBIDDEN_PATH_PATTERNS.find(({ pattern }) => pattern.test(relativePath));
  if (forbidden) throw new Error(`refusing to ship \`${relativePath}\` (${forbidden.reason})`);
}

/**
 * Says whether a staged file is pinned in the manifest `checksums`.
 *
 * @param relativePath - Path inside the plugin directory (string)
 * @returns True for code and JSON files outside node_modules, except the manifest (boolean)
 */
export function isPinnedPath(relativePath) {
  if (relativePath === MANIFEST_FILE_NAME) return false;
  if (relativePath.split("/").includes("node_modules")) return false;
  if (PINNED_FILE_NAMES.has(relativePath.split("/").at(-1))) return true;
  return PINNED_EXTENSIONS.some((extension) => relativePath.endsWith(extension));
}

function computeChecksums(stagedDirectory, stagedFiles, { pinEveryFile = false } = {}) {
  const isPinned = (relativePath) => (pinEveryFile ? relativePath !== MANIFEST_FILE_NAME : isPinnedPath(relativePath));
  return Object.fromEntries(
    stagedFiles.filter((relativePath) => isPinned(relativePath)).map((relativePath) => [relativePath, sha256Hex(readFileSync(join(stagedDirectory, relativePath)))]),
  );
}

/**
 * Returns a copy of the manifest with `checksums` placed right after the runtime fields.
 *
 * @param manifest - Source manifest (object)
 * @param checksums - Relative path to sha256 map (object)
 * @returns The manifest to ship (object)
 * @throws Error - When the entrypoint (plugin.mjs, or the file `args` names) is not pinned
 */
export function withChecksums(manifest, checksums) {
  assertEntrypointPinned(manifest, checksums);
  const releasedManifest = {};
  for (const [key, value] of Object.entries(manifest)) {
    if (key === "nodes") releasedManifest.checksums = checksums;
    releasedManifest[key] = value;
  }
  releasedManifest.checksums ??= checksums;
  return releasedManifest;
}

/**
 * Checks that what a host runs (plugin.mjs, or the file `args` names) or, for an MCP preset, what it reads (the guide) is pinned.
 *
 * @param manifest - The manifest (object)
 * @param checksums - Its relative path to sha256 map (object)
 * @throws Error - Naming the unpinned file, or a preset with no pinned file at all
 */
export function assertEntrypointPinned(manifest, checksums) {
  if (!isMcpPreset(manifest)) {
    const entrypoint = entrypointOf(manifest);
    if (!checksums[entrypoint]) throw new Error(`${manifest.name}: the entrypoint ${entrypoint} must be pinned`);
    return;
  }
  const guide = manifest.mcp?.guide?.replace(/^\.\//, "");
  if (guide && !checksums[guide]) throw new Error(`${manifest.name}: the MCP preset guide ${guide} must be pinned`);
  if (Object.keys(checksums).length === 0) throw new Error(`${manifest.name}: an MCP preset must pin its files (the desktop app refuses an empty checksums map)`);
}

function buildArchiveEntries(stagedDirectory, pluginName) {
  const archiveEntries = [{ path: pluginName, type: "directory" }];
  for (const entry of readdirSync(stagedDirectory, { withFileTypes: true, recursive: true })) {
    const absolutePath = join(entry.parentPath, entry.name);
    const archivePath = `${pluginName}/${relative(stagedDirectory, absolutePath).split(sep).join("/")}`;
    if (entry.isDirectory()) {
      archiveEntries.push({ path: archivePath, type: "directory" });
    } else if (entry.isFile()) {
      const executable = (lstatSync(absolutePath).mode & 0o111) !== 0;
      archiveEntries.push({ path: archivePath, type: "file", content: readFileSync(absolutePath), executable });
    } else {
      throw new Error(`${archivePath}: only regular files and directories can be archived`);
    }
  }
  return archiveEntries;
}

/** Commit time of the last change under a directory (a plugin, a skill): a stable mtime so repacking is reproducible. */
export function lastCommitTime(sourceDirectory, commandEnvironment) {
  const gitResult = spawnSync("git", ["log", "-1", "--format=%ct", "--", "."], { cwd: sourceDirectory, encoding: "utf8", env: commandEnvironment });
  const commitSeconds = Number.parseInt(gitResult.stdout.trim(), 10);
  return Number.isFinite(commitSeconds) ? commitSeconds : 0;
}

/** @returns Lowercase hex sha256 of the bytes (string) */
export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

/**
 * Builds one catalog entry from a released manifest and its tarball.
 *
 * Nodes carry their `config_schema` (verbatim) and `outputs` (when the manifest
 * declares them) so an agent builder can write correct steps for a plugin that is
 * not installed yet. These are additive fields: schema-1 readers ignore them.
 *
 * @param releasedManifest - The manifest inside the tarball (object)
 * @param tarball - The published tarball (object)
 * @param tarball.sha256 - Hex sha256 of the tarball bytes (string)
 * @param tarball.sizeBytes - Tarball size (number)
 * @param tarball.readmeText - The plugin README shipped in the tarball, or null (string|null)
 * @param pluginStatuses - Maturity labels by plugin name (object, default: the repo's plugin-status.json). They come
 *   from the repo at catalog time, not from the tarball, so relabelling a plugin needs no new release
 * @param readIcon - Returns `{assetName}` for a plugin name (function, default: readPluginIcon). Like the status, the
 *   icon comes from the repo at catalog time; `icon_url` points at its content-addressed `catalog` release asset
 * @param wasmRuntimes - WebAssembly builds by plugin name (Map, default: the repo's wasm/builds.json); like the
 *   status, they come from the repo at catalog time and add `runtimes` to the entries of plugins that have one
 * @returns A catalog `plugins[]` entry (object)
 * @throws Error - When the plugin has no entry in plugin-status.json, or no valid icon.svg
 */
export function buildCatalogEntry(releasedManifest, tarball, pluginStatuses = readPluginStatuses(), readIcon = readPluginIcon, wasmRuntimes = readRepositoryWasmRuntimes(RELEASE_REPOSITORY)) {
  const { name, version } = releasedManifest;
  const statusEntry = statusForPlugin(pluginStatuses, name);
  const { assetName: iconAssetName } = readIcon(name);
  const tag = releaseTagFor(name, version);
  const { tarballName, platforms } = describeCatalogArtifacts(releasedManifest, tarball);
  return assembleCatalogEntry(releasedManifest, tarball, {
    displayName: displayNameFor(name),
    iconAssetName,
    tarballUrl: releaseAssetUrl(tag, tarballName),
    platforms,
    needsBrowser: needsBrowser(releasedManifest),
    statusEntry,
    source: OFFICIAL_SOURCE,
    publisher: OFFICIAL_PUBLISHER,
    repositoryUrl: officialPluginTreeUrl(name, tag),
    readmeUrl: `https://github.com/${RELEASE_REPOSITORY}/blob/${tag}/${name}/README.md`,
    runtimes: describeRuntimes(name, wasmRuntimes),
    declaredRequirements: readDeclaredRequirements(),
    pluginHosts: readPluginHosts(),
  });
}

/**
 * The top-level tarball and the `platforms` map of an official catalog entry.
 *
 * @param releasedManifest - The released manifest (object)
 * @param tarball - `{sha256, sizeBytes, artifacts?}`; artifacts as packPlugin or describePublishedRelease give them (object)
 * @returns `{tarballName, platforms}`; platforms is undefined for a plugin that is not native, else
 *   `{<platform>: {tarball_url, sha256, size_bytes}}` in NATIVE_PLATFORMS order (object)
 * @throws Error - When a native plugin has no PRIMARY_NATIVE_PLATFORM tarball, or the top-level sha256 is not its
 */
export function describeCatalogArtifacts(releasedManifest, tarball) {
  const { name, version } = releasedManifest;
  const platformArtifacts = (tarball.artifacts ?? []).filter((artifact) => artifact.platform);
  if (platformArtifacts.length === 0) return { tarballName: tarballNameFor(name, version), platforms: undefined };
  const primary = platformArtifacts.find((artifact) => artifact.platform === PRIMARY_NATIVE_PLATFORM);
  if (!primary) throw new Error(`${name} ${version}: a native plugin needs its ${PRIMARY_NATIVE_PLATFORM} tarball`);
  if (primary.sha256 !== tarball.sha256 || primary.sizeBytes !== tarball.sizeBytes) {
    throw new Error(`${name} ${version}: the top-level tarball must be the ${PRIMARY_NATIVE_PLATFORM} one`);
  }
  const tag = releaseTagFor(name, version);
  const ordered = NATIVE_PLATFORMS.flatMap((platform) => platformArtifacts.filter((artifact) => artifact.platform === platform));
  const platforms = Object.fromEntries(ordered.map((artifact) => [artifact.platform, {
    tarball_url: releaseAssetUrl(tag, tarballNameFor(name, version, artifact.platform)),
    sha256: artifact.sha256,
    size_bytes: artifact.sizeBytes,
  }]));
  return { tarballName: primary.tarballName ?? tarballNameFor(name, version, PRIMARY_NATIVE_PLATFORM), platforms };
}

/**
 * Assembles a catalog entry from a released manifest, its tarball and the listing data that does not come from
 * the tarball. Shared by official entries (buildCatalogEntry) and community entries (community-ingest.mjs).
 *
 * @param releasedManifest - The manifest inside the tarball (object)
 * @param tarball - `{sha256, sizeBytes, readmeText, settingsText}` of the published tarball; settingsText is its
 *   graphrt-settings.json (see plugin-settings.mjs), whose valid items become the entry's `settings` (object)
 * @param listing - Listing data (object)
 * @param listing.displayName - `display_name` (string)
 * @param listing.iconAssetName - The icon's `catalog` release asset name (string)
 * @param listing.tarballUrl - Where the published tarball is downloaded (string); for a native plugin the
 *   PRIMARY_NATIVE_PLATFORM tarball
 * @param listing.platforms - `{<platform>: {tarball_url, sha256, size_bytes}}` of a native plugin (object, optional;
 *   omitted from the entry when absent). The top-level tarball fields then describe its PRIMARY_NATIVE_PLATFORM entry
 * @param listing.needsBrowser - Whether the plugin depends on Playwright (boolean)
 * @param listing.statusEntry - `{status, reason, tos_risk, tos_notes?}` (object). `tos_notes` is copied to the entry
 *   only for a `medium` or `high` risk: the one or two sentences a host shows as the warning before an install
 * @param listing.source - `"official"` or `"community"` (string)
 * @param listing.publisher - Who maintains the plugin (string)
 * @param listing.repositoryUrl - https URL of the plugin's source (string)
 * @param listing.readmeUrl - https URL of the plugin README (string)
 * @param listing.runtimes - Runtimes a user can pick (object[], optional; omitted from the entry when absent)
 * @param listing.declaredRequirements - Floors from plugin-requirements.json by plugin name (object, optional). With
 *   what the manifest uses they give `min_app_version`, the oldest graphrt Desktop that can use the plugin (see
 *   app-requirements.mjs); the field is left out for a plugin that runs on every release. A manifest's
 *   `min_graphrt_version` is copied as is
 * @param listing.pluginHosts - Entries from plugin-hosts.json by plugin name (object, optional). A listed plugin gets
 *   `desktop_only` and `desktop_only_reason` (see plugin-hosts.mjs); community entries pass none
 * @returns A catalog `plugins[]` entry (object)
 */
export function assembleCatalogEntry(releasedManifest, { sha256, sizeBytes, readmeText = null, settingsText = null }, listing) {
  const permissions = releasedManifest.permissions ?? {};
  // Only the valid items of the shipped file, as the app reads it; a plugin without the file has no `settings`.
  const settings = settingsText === null ? [] : parsePluginSettings(settingsText, permissions.env ?? []).settings;
  const manifestNodes = releasedManifest.nodes ?? [];
  return {
    name: releasedManifest.name,
    display_name: listing.displayName,
    version: releasedManifest.version,
    description: releasedManifest.description ?? "",
    icon_url: releaseAssetUrl(CATALOG_TAG, listing.iconAssetName),
    tarball_url: listing.tarballUrl,
    sha256,
    size_bytes: sizeBytes,
    ...(listing.platforms ? { platforms: listing.platforms } : {}),
    permissions: catalogPermissions(permissions),
    needs_browser: listing.needsBrowser,
    // An MCP preset runs no code, so it needs no Node.js.
    node: isMcpPreset(releasedManifest) ? null : NODE_REQUIREMENT,
    warning: readmeText ? extractCatalogWarning(readmeText) : null,
    status: listing.statusEntry.status,
    status_reason: listing.statusEntry.reason,
    tos_risk: listing.statusEntry.tos_risk,
    ...tosNotesField(listing.statusEntry),
    source: listing.source,
    publisher: listing.publisher,
    repository_url: listing.repositoryUrl,
    operations_count: manifestNodes.length,
    nodes: manifestNodes.map((manifestNode) => buildCatalogNode(manifestNode)),
    tools: (releasedManifest.tools ?? []).map((tool) => tool.name),
    ...(settings.length > 0 ? { settings } : {}),
    ...(listing.runtimes ? { runtimes: listing.runtimes } : {}),
    ...(isMcpPreset(releasedManifest) ? { mcp_server: { url: releasedManifest.mcp.url, auth: releasedManifest.mcp.auth ?? "none" } } : {}),
    ...appRequirementFields(releasedManifest, listing.declaredRequirements ?? {}),
    ...pluginHostFields(releasedManifest.name, listing.pluginHosts ?? {}),
    // The oldest graphrt that loads the plugin, so a host can tell before a download (graphrt docs/plugin-manifest.md).
    ...(releasedManifest.min_graphrt_version ? { min_graphrt_version: releasedManifest.min_graphrt_version } : {}),
    readme_url: listing.readmeUrl,
  };
}

/**
 * The `permissions` of a catalog entry: what a host shows and asks the person to approve before it installs.
 *
 * `network`, `secrets` and `env` are always there, as every Desktop reads them. The sandbox keys
 * (SANDBOX_PERMISSION_KEYS: `secret_names`, `domains`, `fs`, `exec`) are copied as the manifest writes them, and only
 * when the manifest has them: Desktop 0.4.6 and newer read them in the same form (its `CatalogPermissions`), show
 * them, have the person approve exactly what the entry lists, and refuse a tarball whose manifest asks for more ("asks
 * for more than you approved"). Desktop 0.4.5 and older and the graphrt CLI ignore keys they do not know. The
 * marketplace service keeps the key names for its `permission` filter, so `exec: false` also matches
 * `permission=exec` (as `network: false` already matches `permission=network`). A plugin without them keeps the entry
 * it always had. Community manifests are checked first (community-manifest.mjs), since Desktop reads these keys with
 * strict types and one wrong type would make the whole index unreadable.
 *
 * @param permissions - The released manifest's `permissions` (object)
 * @returns The entry's `permissions` (object)
 */
export function catalogPermissions(permissions) {
  const entryPermissions = { network: Boolean(permissions.network), secrets: Boolean(permissions.secrets), env: permissions.env ?? [] };
  for (const key of SANDBOX_PERMISSION_KEYS) {
    if (Object.hasOwn(permissions, key)) entryPermissions[key] = permissions[key];
  }
  return entryPermissions;
}

/** The `tos_risk` ratings a host warns about; only their `tos_notes` go into the catalog. */
const TOS_RISKS_WITH_NOTES = new Set(["medium", "high"]);

/**
 * The catalog field with the terms-of-service note of a risky plugin.
 *
 * A host warns before it installs a plugin rated `medium` or `high` (Graphrt Desktop shows the note on the install
 * card and tells its agent builder to pass it on). `status_reason` says why the plugin is not stable, not what the
 * terms forbid, so the note is carried too. Lower ratings leave it out: nothing is shown for them, and the v1
 * `index.json` has little room.
 *
 * @param statusEntry - `{tos_risk, tos_notes?}` (object)
 * @returns `{tos_notes}`, or `{}` for a low or unrated risk and for an entry without notes (object)
 */
export function tosNotesField(statusEntry) {
  const notes = typeof statusEntry.tos_notes === "string" ? statusEntry.tos_notes.trim() : "";
  return TOS_RISKS_WITH_NOTES.has(statusEntry.tos_risk) && notes ? { tos_notes: notes } : {};
}

/** @returns This repo's tree URL of an official plugin at its release tag (string) */
export function officialPluginTreeUrl(pluginName, releaseTag) {
  return `https://github.com/${RELEASE_REPOSITORY}/tree/${releaseTag}/${pluginName}`;
}

/**
 * Describes one manifest node for the catalog.
 *
 * @param manifestNode - A `nodes[]` entry of the released manifest (object)
 * @returns `{kind, title, description, config_schema, outputs?}` (object)
 */
export function buildCatalogNode({ kind, title, description, config_schema: configSchema, outputs }) {
  const catalogNode = { kind, title: title ?? kind, description: description ?? "", config_schema: configSchema ?? { type: "object" } };
  if (Array.isArray(outputs)) catalogNode.outputs = outputs;
  return catalogNode;
}

/**
 * Extracts `> **Warning:** ...` blockquotes from a plugin README so release pages
 * and the catalog carry the same warning users see in the setup guide.
 *
 * @param readmeText - README markdown (string)
 * @returns Warning blockquotes, each as markdown (string[])
 */
export function extractReadmeWarnings(readmeText) {
  const warnings = [];
  let currentQuote = null;
  const flushQuote = () => {
    if (currentQuote && /\*\*Warning/i.test(currentQuote[0])) warnings.push(currentQuote.join("\n"));
    currentQuote = null;
  };
  for (const line of readmeText.split("\n")) {
    if (line.startsWith(">")) {
      currentQuote ??= [];
      currentQuote.push(line);
      continue;
    }
    flushQuote();
  }
  flushQuote();
  return warnings;
}

/**
 * The catalog `warning`: the first README warning blockquote as one line of text,
 * without the quote markers and the `**Warning:**` label (inline markdown kept).
 *
 * @param readmeText - README markdown (string)
 * @returns The warning text, or null when the README has no warning blockquote (string|null)
 */
export function extractCatalogWarning(readmeText) {
  const [firstWarning] = extractReadmeWarnings(readmeText);
  if (!firstWarning) return null;
  const warningText = firstWarning
    .split("\n")
    .map((line) => line.replace(/^>\s?/, "").trim())
    .filter(Boolean)
    .join(" ")
    .replace(/^\*\*Warning:?\*\*:?\s*/i, "");
  return warningText || null;
}

/**
 * Describes a published tarball from its own bytes: sha256, size, the shipped
 * manifest and README. The catalog is built from this, never from local sources,
 * so it matches what was released.
 *
 * @param tarballName - Asset name, e.g. `meta-api-0.1.0.tar.gz` (string)
 * @param tarballBytes - The tarball bytes (Buffer)
 * @param options - Reading options
 * @param options.maxUnpackedBytes - Refuse a tarball that unpacks to more than this (number, default: no limit)
 * @returns `{tarballName, sha256, sizeBytes, manifest, readmeText, settingsText}`; settingsText is the shipped
 *   graphrt-settings.json, or null (object)
 * @throws Error - When the tarball has no top-level `<name>/graphrt-plugin.json`
 */
export function describeTarballBytes(tarballName, tarballBytes, { maxUnpackedBytes = undefined } = {}) {
  const archiveEntries = readTarGz(tarballBytes, { maxUnpackedBytes });
  const findTopLevelFile = (fileName) =>
    archiveEntries.find((entry) => entry.type === "file" && entry.path.endsWith(`/${fileName}`) && entry.path.split("/").length === 2);
  const manifestEntry = findTopLevelFile(MANIFEST_FILE_NAME);
  if (!manifestEntry) throw new Error(`${tarballName}: tarball has no ${MANIFEST_FILE_NAME}`);
  const readmeEntry = findTopLevelFile(README_FILE_NAME);
  const settingsEntry = findTopLevelFile(SETTINGS_FILE_NAME);
  return {
    tarballName,
    sha256: sha256Hex(tarballBytes),
    sizeBytes: tarballBytes.length,
    manifest: JSON.parse(manifestEntry.content.toString("utf8")),
    readmeText: readmeEntry ? readmeEntry.content.toString("utf8") : null,
    settingsText: settingsEntry ? settingsEntry.content.toString("utf8") : null,
  };
}

/**
 * Lists how a rebuilt catalog differs from the previous one in what it must keep:
 * every previous official plugin still listed, with the same version, sha256, size, URL and platform tarballs. Community
 * entries are not compared: they change version or disappear through community-plugins.json.
 *
 * @param previousCatalog - The catalog currently published (object)
 * @param nextEntries - The rebuilt catalog entries (object[])
 * @returns Human-readable differences; empty when nothing was dropped or changed (string[])
 */
export function findCatalogRegressions(previousCatalog, nextEntries, { withheld = [] } = {}) {
  const withheldVersions = new Set(withheld);
  const nextByName = new Map(nextEntries.map((entry) => [entry.name, entry]));
  const regressions = [];
  // Community entries come and go with community-plugins.json (a new version, a removal), so only official ones are kept.
  for (const previousEntry of (previousCatalog.plugins ?? []).filter((entry) => entry.source !== COMMUNITY_SOURCE && !withheldVersions.has(`${entry.name}@${entry.version}`))) {
    const nextEntry = nextByName.get(previousEntry.name);
    if (!nextEntry) {
      regressions.push(`${previousEntry.name}: missing from the rebuilt catalog`);
      continue;
    }
    for (const field of ["version", "sha256", "size_bytes", "tarball_url"]) {
      if (previousEntry[field] !== nextEntry[field]) regressions.push(`${previousEntry.name}: ${field} ${previousEntry[field]} -> ${nextEntry[field]}`);
    }
    const [previousPlatforms, nextPlatforms] = [previousEntry, nextEntry].map((entry) => JSON.stringify(entry.platforms ?? null));
    if (previousPlatforms !== nextPlatforms) regressions.push(`${previousEntry.name}: platforms ${previousPlatforms} -> ${nextPlatforms}`);
  }
  return regressions;
}

/** A plugin needs a browser when it depends on Playwright (detected from the checked-in package.json). */
function needsBrowser(releasedManifest) {
  const packageJsonPath = join(REPO_ROOT, releasedManifest.name, "package.json");
  if (!existsSync(packageJsonPath)) return false;
  return dependsOnBrowser(JSON.parse(readFileSync(packageJsonPath, "utf8")));
}

/**
 * Says whether a plugin's package.json depends on Playwright (the catalog's `needs_browser`).
 *
 * @param packageJson - Parsed package.json, or null (object|null)
 * @returns True when `dependencies` names playwright or playwright-core (boolean)
 */
export function dependsOnBrowser(packageJson) {
  const dependencies = packageJson?.dependencies ?? {};
  return Object.keys(dependencies).some((dependencyName) => dependencyName === "playwright" || dependencyName === "playwright-core");
}

/**
 * Builds the catalog document (`index.json`).
 *
 * @param catalogEntries - Entries from buildCatalogEntry (object[])
 * @param generatedAt - Generation time (Date)
 * @returns The catalog (object)
 */
export function buildCatalog(catalogEntries, generatedAt) {
  return {
    schema: CATALOG_SCHEMA_VERSION,
    generated_at: generatedAt.toISOString().replace(/\.\d{3}Z$/, "Z"),
    plugins: [...catalogEntries].sort((left, right) => left.name.localeCompare(right.name)),
  };
}

/**
 * Formats a `SHA256SUMS` file (the `sha256sum` format: `<hex>  <file name>`).
 *
 * @param fileHashes - `{fileName, sha256}` pairs (object[])
 * @returns File contents (string)
 */
export function formatSha256Sums(fileHashes) {
  return [...fileHashes]
    .sort((left, right) => left.fileName.localeCompare(right.fileName))
    .map(({ fileName, sha256 }) => `${sha256}  ${fileName}\n`)
    .join("");
}
