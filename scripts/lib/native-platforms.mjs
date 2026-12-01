/**
 * Native plugins: plugins whose production npm dependencies need platform-specific packages (packages with `os`
 * or `cpu` in package-lock.json, such as `@duckdb/node-bindings-linux-x64` or `@img/sharp-darwin-arm64`).
 *
 * npm installs such a binding as an optional dependency of the package that loads it, so packing with
 * `--omit=optional` drops it and the plugin fails at its first import. A native plugin is therefore packed once
 * per platform of NATIVE_PLATFORMS: `npm ci --os=<os> --cpu=<cpu>` (plus `--libc=glibc` on Linux) installs the
 * binding of that platform only, and assertPlatformTree checks the staged tree before it is archived (and
 * tarball-verification.mjs checks each tarball again).
 *
 * A binding counts only when a package that is always installed (neither dev nor optional in the lockfile)
 * depends on it. pdf-tools, for example, gets `@napi-rs/canvas` and its bindings only as an optional dependency of
 * pdfjs-dist; the plugin does not use it, so it stays a plugin with one tarball that ships without them.
 */
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** Platforms a native plugin is packed for, Node style `<process.platform>-<process.arch>`. */
export const NATIVE_PLATFORMS = ["linux-x64", "linux-arm64", "darwin-arm64", "darwin-x64", "win32-x64"];
/** The platform whose tarball a native catalog entry's top-level `tarball_url`, `sha256` and `size_bytes` describe. */
export const PRIMARY_NATIVE_PLATFORM = "linux-x64";

const LINUX_LIBC = "glibc";

/**
 * Splits a platform into what npm and package.json call it.
 *
 * @param platform - A NATIVE_PLATFORMS entry (string)
 * @returns `{os, cpu, libc}`; libc is `glibc` on Linux, else null (object)
 * @throws Error - On a platform that is not in NATIVE_PLATFORMS
 */
export function parseNativePlatform(platform) {
  if (!NATIVE_PLATFORMS.includes(platform)) throw new Error(`unknown platform \`${platform}\` (known: ${NATIVE_PLATFORMS.join(", ")})`);
  const [os, cpu] = platform.split("-");
  return { os, cpu, libc: os === "linux" ? LINUX_LIBC : null };
}

/**
 * The npm options that select a platform's optional packages.
 *
 * @param platform - A NATIVE_PLATFORMS entry (string)
 * @returns `--os`, `--cpu` and, on Linux, `--libc` arguments (string[])
 */
export function npmPlatformArguments(platform) {
  const { os, cpu, libc } = parseNativePlatform(platform);
  return [`--os=${os}`, `--cpu=${cpu}`, ...(libc ? [`--libc=${libc}`] : [])];
}

// A package.json `os`/`cpu`/`libc` list: allowed values, or `!value` exclusions; absent or empty allows anything.
function fieldAllows(values, target) {
  if (!Array.isArray(values) || values.length === 0) return true;
  if (values.includes(`!${target}`)) return false;
  const allowed = values.filter((value) => !value.startsWith("!"));
  return allowed.length === 0 || allowed.includes(target);
}

/**
 * Says whether a package's `os`, `cpu` and `libc` fields allow a platform. A `libc` field only restricts Linux.
 *
 * @param packageFields - A lockfile entry or package.json (object)
 * @param platform - A NATIVE_PLATFORMS entry (string)
 * @returns True when npm would install the package there (boolean)
 */
export function matchesPlatform(packageFields, platform) {
  const { os, cpu, libc } = parseNativePlatform(platform);
  if (!fieldAllows(packageFields.os, os) || !fieldAllows(packageFields.cpu, cpu)) return false;
  return libc === null || fieldAllows(packageFields.libc, libc);
}

/** @returns True for a lockfile entry or package.json that names an `os` or a `cpu` (boolean) */
export function isPlatformSpecific(packageFields) {
  return Array.isArray(packageFields.os) || Array.isArray(packageFields.cpu);
}

/** @returns The package name of a lockfile `packages` key, e.g. `@duckdb/node-bindings-linux-x64` (string) */
export function packageNameFromLockPath(lockPath) {
  return lockPath.slice(lockPath.lastIndexOf("node_modules/") + "node_modules/".length);
}

/**
 * Finds the platform-specific packages a plugin's production dependencies need, grouped by the package that
 * depends on them.
 *
 * @param lockfile - A parsed package-lock.json (lockfileVersion 2 or 3) (object)
 * @returns `{name, bindings}` per depending package, bindings as `{name, os, cpu, libc}`; empty for a plugin that
 *   is not native (object[])
 */
export function findNativeDependencies(lockfile) {
  const entries = Object.entries(lockfile?.packages ?? {});
  const platformEntries = entries.filter(([lockPath, entry]) => lockPath !== "" && !entry.dev && isPlatformSpecific(entry));
  if (platformEntries.length === 0) return [];
  const bindingsByName = new Map(platformEntries.map(([lockPath, entry]) => [packageNameFromLockPath(lockPath), entry]));
  const parents = new Map();
  for (const [lockPath, entry] of entries) {
    // Only packages that are always installed: a binding reached through an optional package is not needed.
    if (entry.dev || entry.optional || entry.devOptional) continue;
    const parentName = lockPath === "" ? (entry.name ?? "(root)") : packageNameFromLockPath(lockPath);
    const dependencyNames = Object.keys({ ...entry.dependencies, ...entry.optionalDependencies });
    for (const dependencyName of dependencyNames.filter((name) => bindingsByName.has(name))) {
      const { os, cpu, libc } = bindingsByName.get(dependencyName);
      if (!parents.has(parentName)) parents.set(parentName, { name: parentName, bindings: [] });
      parents.get(parentName).bindings.push({ name: dependencyName, os, cpu, libc });
    }
  }
  return [...parents.values()].sort((left, right) => left.name.localeCompare(right.name));
}

/**
 * Decides which platforms a plugin is packed for.
 *
 * @param lockfile - The plugin's parsed package-lock.json, or null (object|null)
 * @param platforms - Candidate platforms (string[], default NATIVE_PLATFORMS)
 * @returns null for a plugin that is not native, else `{platforms, skipped, dependencies}`: the platforms every
 *   depending package has a binding for, `{platform, reason}` for the others, and findNativeDependencies (object|null)
 */
export function planNativePlatforms(lockfile, platforms = NATIVE_PLATFORMS) {
  const dependencies = findNativeDependencies(lockfile);
  if (dependencies.length === 0) return null;
  const supported = [];
  const skipped = [];
  for (const platform of platforms) {
    const unsupported = dependencies.filter(({ bindings }) => !bindings.some((binding) => matchesPlatform(binding, platform)));
    if (unsupported.length === 0) supported.push(platform);
    else skipped.push({ platform, reason: `package-lock.json has no binding of ${unsupported.map(({ name }) => `\`${name}\``).join(", ")} for it` });
  }
  return { platforms: supported, skipped, dependencies };
}

/**
 * Reads the package-lock.json of a plugin that has npm dependencies.
 *
 * @param pluginDirectory - The plugin's directory (string)
 * @returns The parsed lockfile, or null when the plugin has no dependencies or no lockfile (object|null)
 */
export function readProductionLockfile(pluginDirectory) {
  const packageJsonPath = join(pluginDirectory, "package.json");
  const lockfilePath = join(pluginDirectory, "package-lock.json");
  if (!existsSync(packageJsonPath) || !existsSync(lockfilePath)) return null;
  if (Object.keys(JSON.parse(readFileSync(packageJsonPath, "utf8")).dependencies ?? {}).length === 0) return null;
  return JSON.parse(readFileSync(lockfilePath, "utf8"));
}

/**
 * Lists the packages installed in a node_modules directory, nested node_modules included.
 *
 * @param nodeModulesDirectory - A node_modules directory (string)
 * @returns `{name, directory, packageJson}` per installed package (object[])
 */
export function listInstalledPackages(nodeModulesDirectory) {
  if (!existsSync(nodeModulesDirectory)) return [];
  const installed = [];
  const visitPackage = (name, directory) => {
    const packageJsonPath = join(directory, "package.json");
    if (!existsSync(packageJsonPath)) return;
    installed.push({ name, directory, packageJson: JSON.parse(readFileSync(packageJsonPath, "utf8")) });
    installed.push(...listInstalledPackages(join(directory, "node_modules")));
  };
  for (const entry of readdirSync(nodeModulesDirectory, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    if (!entry.name.startsWith("@")) {
      visitPackage(entry.name, join(nodeModulesDirectory, entry.name));
      continue;
    }
    for (const scoped of readdirSync(join(nodeModulesDirectory, entry.name), { withFileTypes: true })) {
      if (scoped.isDirectory()) visitPackage(`${entry.name}/${scoped.name}`, join(nodeModulesDirectory, entry.name, scoped.name));
    }
  }
  return installed;
}

/**
 * Removes the installed packages that are built for the platform's OS and CPU but another libc. Lockfiles written
 * by npm 10 and older do not record `libc`, so `npm ci --libc=glibc` still installs the musl variants next to the
 * glibc ones; each installed package.json does carry its `libc`.
 *
 * @param nodeModulesDirectory - The staged plugin's node_modules (string)
 * @param platform - A NATIVE_PLATFORMS entry (string)
 * @returns Names of the removed packages (string[])
 */
export function pruneOtherLibcPackages(nodeModulesDirectory, platform) {
  const removed = [];
  for (const { name, directory, packageJson } of listInstalledPackages(nodeModulesDirectory)) {
    if (!isPlatformSpecific(packageJson) || matchesPlatform(packageJson, platform)) continue;
    if (!matchesPlatform({ os: packageJson.os, cpu: packageJson.cpu }, platform)) continue;
    removePackageDirectory(directory);
    removed.push(name);
  }
  return removed;
}

// Removes an installed package, and its `@scope` directory when that is left empty.
function removePackageDirectory(directory) {
  rmSync(directory, { recursive: true, force: true });
  const scopeDirectory = dirname(directory);
  if (basename(scopeDirectory).startsWith("@") && readdirSync(scopeDirectory).length === 0) rmSync(scopeDirectory, { recursive: true, force: true });
}

/**
 * Removes optional packages that no installed package depends on. npm skips the optional packages of other
 * platforms but still installs what only they need: sharp's `@img/sharp-wasm32` (9 MB) is a dependency of the
 * skipped `@img/sharp-freebsd-wasm32` and `@img/sharp-webcontainers-wasm32`, and pulls in `@emnapi/runtime`.
 * Repeats until nothing more can be removed, so such chains go too. Only packages the lockfile marks optional are
 * candidates, so a required dependency is never removed.
 *
 * @param pluginDirectory - The staged plugin, with its package.json and package-lock.json (string)
 * @returns Names of the removed packages (string[])
 */
export function pruneOrphanedOptionalPackages(pluginDirectory) {
  const lockfile = JSON.parse(readFileSync(join(pluginDirectory, "package-lock.json"), "utf8"));
  const optionalNames = new Set(Object.entries(lockfile.packages ?? {})
    .filter(([lockPath, entry]) => lockPath !== "" && entry.optional)
    .map(([lockPath]) => packageNameFromLockPath(lockPath)));
  const rootPackage = JSON.parse(readFileSync(join(pluginDirectory, "package.json"), "utf8"));
  const dependencyNamesOf = (packageJson) => Object.keys({ ...packageJson.dependencies, ...packageJson.optionalDependencies });
  const removed = [];
  for (;;) {
    const installed = listInstalledPackages(join(pluginDirectory, "node_modules"));
    const neededNames = new Set([rootPackage, ...installed.map(({ packageJson }) => packageJson)].flatMap(dependencyNamesOf));
    const orphans = installed.filter(({ name }) => optionalNames.has(name) && !neededNames.has(name));
    if (orphans.length === 0) return removed;
    for (const { name, directory } of orphans) {
      removePackageDirectory(directory);
      removed.push(name);
    }
  }
}

/**
 * Checks that a staged or extracted plugin holds the platform packages its tarball needs: for a native plugin's
 * tarball, a binding of the platform for every package that depends on one and no package built for another
 * platform; for a tarball without a platform, a plugin that is not native.
 *
 * @param pluginDirectory - The plugin directory, with its package-lock.json and node_modules (string)
 * @param platform - The tarball's platform, or null for the one tarball of a plugin that is not native (string|null)
 * @throws Error - When a binding is missing or foreign, or the tarball's platform does not fit the lockfile
 */
export function assertPlatformTree(pluginDirectory, platform) {
  const plan = planNativePlatforms(readProductionLockfile(pluginDirectory));
  if (!platform) {
    if (!plan) return;
    const parentNames = plan.dependencies.map(({ name }) => `\`${name}\``).join(", ");
    throw new Error(`${parentNames} need platform-specific packages, so the plugin needs one tarball per platform (<name>-<version>-<platform>.tar.gz); a tarball without a platform would ship without them`);
  }
  if (!plan) throw new Error(`the ${platform} tarball has no platform-specific dependencies in package-lock.json`);
  const installed = listInstalledPackages(join(pluginDirectory, "node_modules"));
  for (const { name, packageJson } of installed) {
    if (!isPlatformSpecific(packageJson) && !Array.isArray(packageJson.libc)) continue;
    if (!matchesPlatform(packageJson, platform)) {
      const builtFor = ["os", "cpu", "libc"].filter((field) => packageJson[field]).map((field) => `${field} ${packageJson[field].join("|")}`).join(", ");
      throw new Error(`\`${name}\` in node_modules is built for ${builtFor}, not ${platform} (npm 10 or newer is needed for --os and --cpu)`);
    }
  }
  const installedNames = new Set(installed.map(({ name }) => name));
  for (const { name, bindings } of plan.dependencies) {
    if (bindings.some((binding) => installedNames.has(binding.name))) continue;
    const expected = bindings.filter((binding) => matchesPlatform(binding, platform)).map((binding) => `\`${binding.name}\``);
    throw new Error(`\`${name}\` has no ${platform} binding in node_modules (expected ${expected.join(" or ") || "one, but package-lock.json has none for it"})`);
  }
}
